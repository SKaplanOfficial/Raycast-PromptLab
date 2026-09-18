import { AI, environment, getPreferenceValues } from "@raycast/api";
import { useAI } from "@raycast/utils";
import { useEffect, useRef, useState } from "react";
import fetch from "node-fetch";
import { filterString } from "../lib/context-utils";
import {
  httpError,
  readJSONModelResponse,
  readStreamingModelResponse,
  requestError,
} from "../lib/models/custom-model-http";
import {
  RAYCAST_AI_FALLBACK_MODEL,
  RAYCAST_AI_REPRESENTATIONS,
  RaycastAIRepresentation,
  getFinalSchema,
} from "../lib/models/model-utils";
import { Model } from "../lib/models/types";
import { ExtensionPreferences } from "../lib/preferences/types";
import { useModels } from "./useModels";

type ActiveRequest = {
  controller: AbortController;
};

/**
 * Gets the text response from the model endpoint.
 *
 * @param prompt The full prompt to send to the endpoint.
 * @param execute Whether to execute the request immediately or wait until this value becomes true.
 * @returns The string output received from the model endpoint.
 */
export default function useModel(
  basePrompt: string,
  prompt: string,
  input: string,
  temperature: string,
  execute: boolean,
  modelOverride?: Model,
) {
  const preferences = getPreferenceValues<ExtensionPreferences>();
  const [data, setData] = useState<string>("");
  const [error, setError] = useState<string>();
  const [dataTag, setDataTag] = useState<string>("");
  const [isLoading, setIsLoading] = useState<boolean>(execute);
  const [attempt, setAttempt] = useState<number>(0);
  const models = useModels();
  const activeRequestRef = useRef<ActiveRequest>();

  const preferenceModel: Model = {
    endpoint: preferences.modelEndpoint,
    authType: preferences.authType,
    apiKey: preferences.apiKey,
    inputSchema: preferences.inputSchema,
    outputKeyPath: preferences.outputKeyPath,
    outputTiming: preferences.outputTiming,
    lengthLimit: preferences.lengthLimit,
    temperature: "1.0",
    name: "",
    description: "",
    favorited: false,
    id: "",
    icon: "",
    iconColor: "",
    notes: "",
    isDefault: false,
  };
  const defaultModel = models.models.find((model) => model.isDefault);
  const targetModel =
    modelOverride || defaultModel || (preferenceModel.endpoint == "" ? RAYCAST_AI_FALLBACK_MODEL : preferenceModel);
  const raycastModel =
    RAYCAST_AI_REPRESENTATIONS.includes(targetModel.endpoint.toLowerCase() as RaycastAIRepresentation) ||
    targetModel.endpoint == "" ||
    targetModel.apiKey == "N/A";

  const parsedTemperature = parseFloat(temperature);
  const temp = preferences.includeTemperature && !Number.isNaN(parsedTemperature) ? parsedTemperature : 1.0;

  const headers: { [key: string]: string } = {
    "Content-Type": "application/json",
  };
  if (targetModel.apiKey.length != 0) {
    if (targetModel.authType == "apiKey") {
      headers["Authorization"] = `Api-Key ${targetModel.apiKey.trim()}`;
    } else if (targetModel.authType == "bearerToken") {
      headers["Authorization"] = `Bearer ${targetModel.apiKey.trim()}`;
    } else if (targetModel.authType == "x-api-key") {
      headers["X-API-Key"] = targetModel.apiKey.trim();
    }
  }

  const modelSchema = raycastModel ? {} : getFinalSchema(targetModel, prompt, basePrompt, input, preferences);
  if (preferences.includeTemperature) {
    modelSchema["temperature"] = temp;
  }
  const requestConfiguration = JSON.stringify({
    endpoint: targetModel.endpoint,
    apiKey: targetModel.apiKey,
    authType: targetModel.authType,
    outputKeyPath: targetModel.outputKeyPath,
    outputTiming: targetModel.outputTiming,
    modelSchema,
  });

  const cancelActiveRequest = () => {
    const activeRequest = activeRequestRef.current;
    activeRequestRef.current = undefined;
    activeRequest?.controller.abort();
    setIsLoading(false);
  };

  useEffect(() => {
    if (raycastModel || !execute || (!basePrompt?.length && !prompt?.length)) {
      cancelActiveRequest();
      return;
    }

    cancelActiveRequest();
    const tag = basePrompt + prompt + input;
    const request: ActiveRequest = {
      controller: new AbortController(),
    };
    activeRequestRef.current = request;
    setData("");
    setDataTag(tag);
    setError(undefined);
    setIsLoading(true);

    const finish = () => {
      if (activeRequestRef.current === request) {
        activeRequestRef.current = undefined;
        setIsLoading(false);
      }
    };

    const executeRequest = async () => {
      try {
        const response = await fetch(targetModel.endpoint, {
          method: "POST",
          headers,
          body: JSON.stringify(modelSchema),
          signal: request.controller.signal,
        });
        if (activeRequestRef.current !== request) return;
        if (!response.ok) throw await httpError(response);

        const output =
          targetModel.outputTiming == "sync"
            ? await readJSONModelResponse(response, targetModel.outputKeyPath)
            : await readStreamingModelResponse(response, targetModel.outputKeyPath, (partialOutput) => {
                if (activeRequestRef.current === request) setData(partialOutput);
              });

        if (activeRequestRef.current === request) setData(output);
      } catch (requestFailure) {
        if (activeRequestRef.current === request && !request.controller.signal.aborted) {
          setError(requestError(requestFailure));
        }
      } finally {
        finish();
      }
    };

    void executeRequest();
    return () => {
      if (activeRequestRef.current === request) {
        activeRequestRef.current = undefined;
        request.controller.abort();
        setIsLoading(false);
      }
    };
  }, [execute, basePrompt, input, prompt, attempt, requestConfiguration]);

  const stopModel = () => {
    cancelActiveRequest();
  };

  const canAccessRaycastAI = environment.canAccess(AI);
  const raycastResult = canAccessRaycastAI
    ? {
        ...useAI(filterString(preferences.promptPrefix + prompt + preferences.promptSuffix, 5000), {
          execute: execute && raycastModel,
          creativity: temp,
          model: targetModel.endpoint == "Raycast AI 4" ? "gpt-4" : "gpt-3.5-turbo",
        }),
        dataTag: basePrompt + prompt + input,
        stopModel,
      }
    : {
        data: "",
        isLoading: false,
        revalidate: () => null,
        error: "Raycast AI is not available in this environment.",
        dataTag: basePrompt + prompt + input,
        stopModel,
      };

  if (!basePrompt?.length && !prompt?.length) {
    return {
      data: "",
      isLoading: false,
      revalidate: () => null,
      error: "Prompt cannot be empty",
      dataTag: "",
      stopModel,
    };
  }

  const revalidate = async () => {
    cancelActiveRequest();
    setAttempt((currentAttempt) => currentAttempt + 1);
  };

  if (models.isLoading) {
    return {
      data: "",
      isLoading: execute,
      revalidate: () => null,
      error: undefined,
      dataTag: basePrompt + prompt + input,
      stopModel,
    };
  }

  if (raycastModel) {
    return raycastResult;
  }

  if (targetModel.endpoint.includes(":")) {
    return {
      data,
      isLoading,
      revalidate,
      error,
      dataTag,
      stopModel,
    };
  }

  return {
    data: "",
    isLoading: false,
    revalidate: () => null,
    error: "Invalid Endpoint",
    dataTag: "",
    stopModel,
  };
}
