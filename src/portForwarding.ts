import { invoke } from "@tauri-apps/api/core";
import type { HostKeyChange } from "./api";

export interface ForwardRule {
  id: string;
  device_id: string;
  remote_port: number;
  local_port: number | null;
}

export interface ForwardProblem {
  code: string;
  detail?: string | HostKeyChange;
}

export interface ForwardSummary {
  rule: ForwardRule;
  device_name: string;
  phase: "connecting" | "listening" | "stopping" | "disconnected";
  bound_port: number | null;
  problem: ForwardProblem | null;
}

export const forwardApi = {
  list: () => invoke<ForwardSummary[]>("list_port_forwards"),
  start: (rule: ForwardRule, hostKeyConfirmation?: HostKeyChange) => invoke<ForwardSummary>("start_port_forward", { rule, hostKeyConfirmation }),
  stop: (id: string) => invoke<void>("stop_port_forward", { id }),
  removeInactive: (id: string) => invoke<void>("remove_inactive_port_forward", { id }),
  stopAll: () => invoke<void>("stop_all_port_forwards"),
};

const RULES_KEY = "devport.port-forward-rules.v1";

export function readForwardRules(): ForwardRule[] {
  try {
    const records: unknown = JSON.parse(localStorage.getItem(RULES_KEY) ?? "[]");
    if (!Array.isArray(records)) return [];
    return records.filter((rule): rule is ForwardRule => !!rule && typeof rule.id === "string"
      && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(rule.id)
      && typeof rule.device_id === "string" && rule.device_id.length > 0 && rule.device_id.length <= 256
      && validPort(rule.remote_port) && (rule.local_port === null || validPort(rule.local_port)));
  } catch { return []; }
}

export function saveForwardRules(rules: ForwardRule[]): void {
  localStorage.setItem(RULES_KEY, JSON.stringify(rules));
}

function validPort(port: unknown): port is number {
  return typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65535;
}

export function parseForwardPort(input: string): number | null {
  const value = input.trim();
  const number = Number(value);
  return /^\d+$/.test(value) && validPort(number) ? number : null;
}
