/**
 * Backward-compatible entry point delegating to the Ollama-First Reasoning Engine.
 */

import type { FullDatabaseProfile } from '../localAiAnalytics.ts';
import { reasonAndPlanQuery } from './reasoningEngine.ts';
import type {
  AiStoredMessage,
  DiscoveredDatabaseSchema,
  QueryPlan,
} from './types.ts';

export async function planUserQuery(options: {
  prompt: string;
  hasAttachment: boolean;
  history: AiStoredMessage[];
  profile: FullDatabaseProfile;
  schema: DiscoveredDatabaseSchema;
  ollamaOnline: boolean;
}): Promise<QueryPlan> {
  const { plan } = await reasonAndPlanQuery(options);
  return plan;
}
