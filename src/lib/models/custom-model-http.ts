import { StringDecoder } from "node:string_decoder";
import type { Response } from "node-fetch";

const RESPONSE_BODY_PREVIEW_LENGTH = 500;

type JSONValue = null | boolean | number | string | JSONValue[] | { [key: string]: JSONValue };

/**
 * Incrementally parses data fields from an SSE stream.
 */
export class SSEDataParser {
  private buffer = "";
  private dataLines: string[] = [];

  push(chunk: string): string[] {
    this.buffer += chunk;
    const records: string[] = [];
    this.processBufferedLines(records, false);
    return records;
  }

  finish(): string[] {
    const records: string[] = [];
    this.processBufferedLines(records, true);
    if (this.buffer.length > 0) {
      this.processLine(this.buffer, records);
      this.buffer = "";
    }
    this.dispatch(records);
    return records;
  }

  private processBufferedLines(records: string[], final: boolean) {
    let lineEndingIndex = this.buffer.search(/[\r\n]/);
    while (lineEndingIndex >= 0) {
      const lineEnding = this.buffer[lineEndingIndex];
      if (!final && lineEnding === "\r" && lineEndingIndex === this.buffer.length - 1) {
        return;
      }

      const line = this.buffer.slice(0, lineEndingIndex);
      const lineEndingLength = lineEnding === "\r" && this.buffer[lineEndingIndex + 1] === "\n" ? 2 : 1;
      this.buffer = this.buffer.slice(lineEndingIndex + lineEndingLength);
      this.processLine(line, records);
      lineEndingIndex = this.buffer.search(/[\r\n]/);
    }
  }

  private processLine(line: string, records: string[]) {
    if (line === "") {
      this.dispatch(records);
      return;
    }

    if (line.startsWith(":")) {
      return;
    }

    const separatorIndex = line.indexOf(":");
    const field = separatorIndex < 0 ? line : line.slice(0, separatorIndex);
    if (field === "data") {
      const value = separatorIndex < 0 ? "" : line.slice(separatorIndex + 1).replace(/^ /, "");
      this.dataLines.push(value);
      return;
    }

    // Preserve compatibility with endpoints that stream newline-delimited JSON without SSE fields.
    const trimmedLine = line.trim();
    if (trimmedLine.startsWith("{") || trimmedLine.startsWith("[")) {
      this.dispatch(records);
      records.push(trimmedLine);
    }
  }

  private dispatch(records: string[]) {
    if (this.dataLines.length > 0) {
      records.push(this.dataLines.join("\n"));
      this.dataLines = [];
    }
  }
}

function keyPathParts(path: string): string[] {
  return path
    .trim()
    .split(".")
    .flatMap((part) => part.split(/\[([^\]]+)\]/g))
    .filter(Boolean);
}

export function outputAtKeyPath(payload: unknown, path: string): string | undefined {
  let current = payload;
  for (const part of keyPathParts(path)) {
    if (current === null || typeof current !== "object" || !(part in current)) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[part];
  }

  if (typeof current === "string") {
    return current;
  }
  if (typeof current === "number" || typeof current === "boolean") {
    return String(current);
  }
  return undefined;
}

function apiErrorMessage(body: string): string | undefined {
  try {
    const payload = JSON.parse(body) as JSONValue;
    if (payload && typeof payload === "object" && !Array.isArray(payload)) {
      const error = payload.error;
      if (typeof error === "string") return error;
      if (error && typeof error === "object" && !Array.isArray(error) && typeof error.message === "string") {
        return error.message;
      }
      if (typeof payload.message === "string") return payload.message;
      if (typeof payload.detail === "string") return payload.detail;
    }
  } catch {
    // Fall back to a short plain-text response preview below.
  }

  const preview = body.replace(/\s+/g, " ").trim();
  return preview.length > 0 ? preview.slice(0, RESPONSE_BODY_PREVIEW_LENGTH) : undefined;
}

export async function httpError(response: Response): Promise<Error> {
  let body = "";
  try {
    body = await response.text();
  } catch {
    // The status information is still useful when the response body cannot be read.
  }

  const status = `${response.status}${response.statusText ? ` ${response.statusText}` : ""}`;
  const detail = apiErrorMessage(body);
  return new Error(`Model request failed (HTTP ${status})${detail ? `: ${detail}` : ""}`);
}

export async function readJSONModelResponse(response: Response, outputKeyPath: string): Promise<string> {
  const body = await response.text();
  let payload: unknown;
  try {
    payload = JSON.parse(body);
  } catch (error) {
    const detail = error instanceof Error ? `: ${error.message}` : "";
    throw new Error(`Couldn't parse model response as JSON${detail}`);
  }

  const output = outputAtKeyPath(payload, outputKeyPath);
  if (output === undefined) {
    throw new Error(`Model response did not contain output at key path "${outputKeyPath}"`);
  }
  return output;
}

function appendOutput(current: string, output: string): string {
  return output.startsWith(current) ? output : current + output;
}

export async function readStreamingModelResponse(
  response: Response,
  outputKeyPath: string,
  onUpdate?: (text: string) => void,
): Promise<string> {
  if (response.body === null) {
    throw new Error("Model response did not contain a readable stream");
  }

  const parser = new SSEDataParser();
  const decoder = new StringDecoder("utf8");
  let text = "";
  let foundOutput = false;
  let receivedDone = false;

  const processRecords = (records: string[]): boolean => {
    for (const record of records) {
      const trimmedRecord = record.trim();
      if (trimmedRecord.length === 0) {
        continue;
      }
      if (trimmedRecord === "[DONE]") {
        return true;
      }

      let payload: unknown;
      try {
        payload = JSON.parse(trimmedRecord);
      } catch (error) {
        const detail = error instanceof Error ? `: ${error.message}` : "";
        throw new Error(`Couldn't parse streaming model response as JSON${detail}`);
      }

      const output = outputAtKeyPath(payload, outputKeyPath);
      if (output !== undefined) {
        foundOutput = true;
        text = appendOutput(text, output);
        onUpdate?.(text);
      }
    }
    return false;
  };

  for await (const chunk of response.body) {
    const decodedChunk = typeof chunk === "string" ? chunk : decoder.write(chunk);
    if (processRecords(parser.push(decodedChunk))) {
      receivedDone = true;
      break;
    }
  }

  if (!receivedDone) {
    processRecords(parser.push(decoder.end()));
    processRecords(parser.finish());
  }
  if (!foundOutput) {
    throw new Error(`Model response did not contain output at key path "${outputKeyPath}"`);
  }
  return text;
}

export function requestError(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}
