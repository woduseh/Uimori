import { failureLabel } from './failure-label.js';
import { ProviderContractError } from './provider-errors.js';
import { ProviderTransportError, reportTransportFailure } from './provider-fetch.js';
import type { ProviderExecutionOptions, ProviderResult } from './transport.js';

export const INTERNAL_FAULT = 'INTERNAL_FAULT';

export type ProviderCallFault = {
  source: 'onWire' | 'onProgress' | 'onThought' | 'execution';
  label: string;
};

type HostCallbacks = Pick<
  ProviderExecutionOptions,
  'onWire' | 'onProgress' | 'onProgressEnd' | 'onThought'
>;

export type ProviderCallFaults = ReturnType<typeof createProviderCallFaults>;

export function createProviderCallFaults(call: { role: string; protocol: string }) {
  const faults: ProviderCallFault[] = [];
  const record = (source: ProviderCallFault['source'], error: unknown) => {
    const fault = { source, label: failureLabel(error) };
    faults.push(fault);
    process.stderr.write(
      `PROVIDER_CALL_FAULT ${source} ${call.role} ${call.protocol} ${fault.label}\n`
    );
  };
  const presentation = (source: 'onProgress' | 'onThought', signal: AbortSignal) => {
    let live = true;
    return <A extends unknown[]>(listener: ((...args: A) => void | Promise<void>) | undefined) =>
      listener &&
      (async (...args: A): Promise<void> => {
        if (!live) return;
        try {
          await listener(...args);
        } catch (error) {
          if (!live) return;
          live = false;
          if (!signal.aborted) record(source, error);
        }
      });
  };
  return {
    host(options: HostCallbacks & Pick<ProviderExecutionOptions, 'signal'>): HostCallbacks {
      const { signal, onWire } = options;
      const progress = presentation('onProgress', signal);
      return {
        onProgress: progress(options.onProgress),
        onProgressEnd: progress(options.onProgressEnd),
        onThought: presentation('onThought', signal)(options.onThought),
        onWire:
          onWire &&
          (async (wire, resumeAttemptId) => {
            try {
              return await onWire(wire, resumeAttemptId);
            } catch (error) {
              if (error instanceof ProviderContractError) throw error;
              if (!signal.aborted) record('onWire', error);
              throw new ProviderContractError(INTERNAL_FAULT);
            }
          }),
      };
    },
    failureCode(error: unknown, signal: AbortSignal): string {
      if (error instanceof ProviderContractError) return error.code;
      if (error instanceof ProviderTransportError) {
        if (!signal.aborted) reportTransportFailure(call, error);
        return error.code;
      }
      if (!signal.aborted) record('execution', error);
      return INTERNAL_FAULT;
    },
    stamp(result: ProviderResult): ProviderResult {
      return faults.length ? { ...result, faults: [...faults] } : result;
    },
  };
}
