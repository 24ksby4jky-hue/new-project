import { modelInputs, sigmoid } from './engine.js';
import type { FeatureSnapshot, ModelArtifact, RiskEvent } from './policy.js';

export interface ModelPrediction {
  version: string;
  probability: number;
}

export interface ModelProvider {
  readonly version: string;
  predict(event: RiskEvent, features: FeatureSnapshot): Promise<ModelPrediction>;
}

/**
 * Default local logistic regression provider using data/model.json weights.
 */
export class LocalLogisticModelProvider implements ModelProvider {
  readonly version: string;

  constructor(private readonly artifact: ModelArtifact) {
    this.version = artifact.version;
  }

  async predict(event: RiskEvent, features: FeatureSnapshot): Promise<ModelPrediction> {
    const inputs = modelInputs(event, features);
    const z = inputs.reduce(
      (sum, value, index) => sum + value * (this.artifact.weights[index] ?? 0),
      this.artifact.bias
    );
    return {
      version: this.artifact.version,
      probability: sigmoid(z)
    };
  }
}

/**
 * External HTTP ML inference provider (e.g., Python FastAPI / ONNX service)
 * with strict timeout and automatic fallback to LocalLogisticModelProvider.
 */
export class HttpModelProvider implements ModelProvider {
  readonly version: string;

  constructor(
    private readonly endpointUrl: string,
    private readonly fallback: ModelProvider,
    private readonly options: {
      timeoutMs?: number;
      apiKey?: string;
      fetchImpl?: typeof fetch;
    } = {}
  ) {
    this.version = `remote(${endpointUrl})`;
  }

  async predict(event: RiskEvent, features: FeatureSnapshot): Promise<ModelPrediction> {
    const timeoutMs = this.options.timeoutMs ?? 200;
    const fetchFn = this.options.fetchImpl ?? fetch;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref();

    try {
      const response = await fetchFn(this.endpointUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(this.options.apiKey ? { Authorization: `Bearer ${this.options.apiKey}` } : {})
        },
        body: JSON.stringify({ event, features }),
        signal: controller.signal
      });
      if (!response.ok) {
        return this.fallback.predict(event, features);
      }
      const data = (await response.json()) as { version?: unknown; probability?: unknown };
      if (
        typeof data.probability !== 'number' ||
        !Number.isFinite(data.probability) ||
        data.probability < 0 ||
        data.probability > 1
      ) {
        return this.fallback.predict(event, features);
      }
      return {
        version: typeof data.version === 'string' && data.version ? data.version : this.version,
        probability: data.probability
      };
    } catch {
      return this.fallback.predict(event, features);
    } finally {
      clearTimeout(timer);
    }
  }
}
