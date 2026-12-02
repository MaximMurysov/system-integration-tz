import {
  BadGatewayException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type {
  EmulatorControlState,
  SetEmulatorScenarioInput,
  SetEmulatorScenarioResponse,
} from '@system-integration/contracts';
import {
  EmulatorControlClient,
  EmulatorControlClientError,
} from './emulator-control-client';
import type { EmulatorControlConfig } from './emulator-control-config';

export class EmulatorControlService {
  constructor(
    private readonly config: EmulatorControlConfig,
    private readonly client: EmulatorControlClient,
  ) {}

  async getState(): Promise<EmulatorControlState> {
    this.ensureEnabled();
    try {
      return await this.client.fetchState();
    } catch (error) {
      throw this.mapError(error);
    }
  }

  async setScenario(
    input: SetEmulatorScenarioInput,
  ): Promise<SetEmulatorScenarioResponse> {
    this.ensureEnabled();
    try {
      return await this.client.setScenario(input);
    } catch (error) {
      throw this.mapError(error);
    }
  }

  private ensureEnabled() {
    if (!this.config.enabled) {
      throw new ServiceUnavailableException({
        code: 'EMULATOR_CONTROL_DISABLED',
      });
    }
  }

  private mapError(error: unknown): Error {
    if (error instanceof EmulatorControlClientError) {
      if (error.code === 'EXTERNAL_BAD_RESPONSE') {
        return new BadGatewayException({ code: error.code });
      }
      return new ServiceUnavailableException({ code: error.code });
    }
    return new ServiceUnavailableException({ code: 'EXTERNAL_UNAVAILABLE' });
  }
}
