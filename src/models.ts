import type { Field, RuntimeModel, RuntimeModelVersion, SelectChoice } from '../../application';

type Translate = (token: string, values?: Record<string, string | number>) => string;

// A model as Codex's `model/list` answers it; only these members are read.
export interface CodexModel {
  id: string;
  displayName?: string;
  hidden?: boolean;
  supportedReasoningEfforts?: { reasoningEffort?: string; description?: string }[];
  defaultReasoningEffort?: string;
}

// gpt-6.3-astra is version 6.3 of the family Astra, and gpt-5.5 is version
// 5.5 of a family with no name.
const versioned = /^gpt-(\d+)(?:\.(\d+))?(?:-([a-z][a-z0-9-]*))?$/i;
const named = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']);

const capital = (word: string): string => `${word.charAt(0).toUpperCase()}${word.slice(1)}`;

export function effortField(model: CodexModel, t: Translate): Field | null {
  const choices: SelectChoice[] = [];
  for (const effort of Array.isArray(model.supportedReasoningEfforts) ? model.supportedReasoningEfforts : []) {
    const value = effort?.reasoningEffort;
    if (typeof value !== 'string' || value === '' || choices.some((choice) => choice.value === value)) continue;
    const label = named.has(value) ? t(`models.effort_${value}`) : capital(value);
    choices.push(typeof effort.description === 'string' && effort.description !== '' ? { value, label, description: effort.description } : { value, label });
  }
  if (choices.length === 0) return null;
  const usual = model.defaultReasoningEffort;
  return {
    type: 'select',
    key: 'effort',
    label: t('models.effort'),
    description: t('models.effort_description'),
    ...(typeof usual === 'string' && choices.some((choice) => choice.value === usual) ? { default: usual } : {}),
    choices,
  };
}

// Families in the order Codex lists their first model, which is the order it
// recommends them in, each newest first.
export function toRuntimeModels(models: readonly CodexModel[], t: Translate): RuntimeModel[] {
  const groups = new Map<string, { label: string; versions: { order: number; version: RuntimeModelVersion }[] }>();
  const seen = new Set<string>();
  for (const model of models) {
    if (typeof model.id !== 'string' || model.id === '' || model.hidden === true || seen.has(model.id)) continue;
    seen.add(model.id);
    const name = typeof model.displayName === 'string' && model.displayName !== '' ? model.displayName : model.id;
    const parts = versioned.exec(model.id);
    const family = parts ? (parts[3] ?? '').toLowerCase() : null;
    const key = family === null ? `model ${model.id}` : `family ${family}`;
    const label = family === null ? name : family === '' ? 'GPT' : `GPT ${family.split('-').map(capital).join(' ')}`;
    const version: RuntimeModelVersion = { id: model.id, label: name };
    const effort = effortField(model, t);
    if (effort) version.settings = [effort];
    const group = groups.get(key) ?? { label, versions: [] };
    group.versions.push({ order: parts ? Number(parts[1]) * 1_000 + Number(parts[2] ?? 0) : 0, version });
    groups.set(key, group);
  }
  return [...groups.values()].map((group) => ({ label: group.label, versions: group.versions.sort((a, b) => b.order - a.order).map((entry) => entry.version) }));
}
