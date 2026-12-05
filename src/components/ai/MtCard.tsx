import { AiMtSettings } from "@/types";
import React from "react";
import { Chip, Input, Switch } from "../ui";

/**
 * DeepL as the last resort for lines every model refused or failed. Off
 * unless a key is entered and the switch is on.
 */
const MtCard: React.FC<{
  value?: AiMtSettings;
  onChange: (value: AiMtSettings | undefined) => void;
}> = ({ value, onChange }) => {
  const apiKey = value?.apiKey || "";
  const update = (patch: Partial<AiMtSettings>) => {
    const next: AiMtSettings = { provider: "deepl", apiKey, enabled: value?.enabled ?? false, ...patch };
    onChange(next.apiKey.trim() || next.enabled ? next : undefined);
  };
  const free = apiKey.trim().endsWith(":fx");

  return (
    <div className="flex flex-col gap-3 rounded-panel border border-line p-3">
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 text-sm font-medium text-ink">DeepL</span>
        {apiKey.trim() && <Chip tone="neutral">{free ? "Free key" : "Pro key"}</Chip>}
      </div>
      <Input
        inputSize="sm"
        mono
        type="password"
        autoComplete="off"
        aria-label="DeepL API key"
        placeholder="DeepL API key (free keys end in :fx)"
        value={apiKey}
        onChange={(e) => update({ apiKey: e.target.value.trim() })}
      />
      <Switch
        size="sm"
        checked={value?.enabled === true}
        disabled={!apiKey.trim()}
        onChange={(checked) => update({ enabled: checked })}
        label="Translate refused lines with DeepL"
        description="Only lines that every model refused or failed are sent, in one request per page. No context or tone; such regions are marked for review."
      />
      <p className="text-xs leading-relaxed text-ink-3">
        DeepL API Free translates 500,000 characters a month.{" "}
        <a
          href="https://www.deepl.com/pro-api"
          target="_blank"
          rel="noreferrer"
          className="text-action underline hover:text-action-hover"
        >
          Get a key
        </a>
      </p>
    </div>
  );
};

export default MtCard;
