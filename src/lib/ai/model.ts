import { createAI, type CloudflareLanguageModelId } from "agents/models/ai-sdk";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { LanguageModel } from "ai";
import type { PortfolioEnv } from "@/lib/ai/env";

export const DEFAULT_WORKERS_AI_MODEL =
  "@cf/meta/llama-4-scout-17b-16e-instruct" as CloudflareLanguageModelId;
export const FALLBACK_WORKERS_AI_MODEL =
  "@cf/meta/llama-3.3-70b-instruct-fp8-fast" as CloudflareLanguageModelId;
export const DEFAULT_OPENROUTER_MODEL = "meta-llama/llama-3.3-70b-instruct:free";

export type ResolvedModelConfig = {
  provider: "workers-ai" | "openrouter";
  modelId: string;
  primary: LanguageModel;
  fallback: LanguageModel;
};

/**
 * Resolve the active chat language model.
 *
 * Defaults to Cloudflare Workers AI (optionally routed through AI Gateway when
 * `AI_GATEWAY_ID` is set). When `LLM_PROVIDER=openrouter` and
 * `OPENROUTER_API_KEY` is present, routes to OpenRouter (either through AI
 * Gateway or directly to openrouter.ai) with Workers AI as fallback if the
 * OpenRouter model rate-limits (429) or errors.
 */
export function resolveChatModel(env: PortfolioEnv): ResolvedModelConfig {
  const gatewayId = env.AI_GATEWAY_ID?.trim() || undefined;
  const rawWorkersAiModel: string | undefined = env.WORKERS_AI_MODEL;
  const workersAiId = (rawWorkersAiModel?.trim() ||
    DEFAULT_WORKERS_AI_MODEL) as CloudflareLanguageModelId;

  const cfAi = createAI({
    binding: env.AI,
    ...(gatewayId ? { id: gatewayId } : {}),
  });

  const workersAiPrimary = cfAi(workersAiId, {
    fallback:
      workersAiId === FALLBACK_WORKERS_AI_MODEL
        ? [DEFAULT_WORKERS_AI_MODEL]
        : [FALLBACK_WORKERS_AI_MODEL],
  });

  const rawProvider: string | undefined = env.LLM_PROVIDER;
  const provider = rawProvider?.trim().toLowerCase();
  const openRouterKey = env.OPENROUTER_API_KEY?.trim();

  if (provider === "openrouter" && openRouterKey) {
    const openRouterModelId =
      env.OPENROUTER_MODEL?.trim() || DEFAULT_OPENROUTER_MODEL;
    const accountId = env.CLOUDFLARE_ACCOUNT_ID?.trim();

    const baseURL =
      gatewayId && accountId
        ? `https://gateway.ai.cloudflare.com/v1/${accountId}/${gatewayId}/openrouter`
        : "https://openrouter.ai/api/v1";

    const openrouter = createOpenAICompatible({
      name: "openrouter",
      baseURL,
      apiKey: openRouterKey,
      headers: {
        "HTTP-Referer": "https://portfolio.brianmoir.dev",
        "X-Title": "Brian Moir Portfolio Assistant",
      },
    });

    const openRouterModel = openrouter.chatModel(openRouterModelId);

    // If AI Gateway is configured on the binding, wrap with gateway fallback to Workers AI.
    const primary = gatewayId
      ? cfAi(openRouterModel, {
          vendorKey: "request",
          fallback: [workersAiId],
        })
      : openRouterModel;

    return {
      provider: "openrouter",
      modelId: openRouterModelId,
      primary,
      fallback: workersAiPrimary,
    };
  }

  return {
    provider: "workers-ai",
    modelId: workersAiId,
    primary: workersAiPrimary,
    fallback: cfAi(FALLBACK_WORKERS_AI_MODEL),
  };
}
