"use client";

import {
  AlertTriangle,
  Check,
  MoreHorizontal,
  PencilRuler,
  Square,
  Trash2,
  X,
  Zap,
} from "lucide-react";
import React from "react";
import { LAST_VIEWED_RING, useLastViewed } from "../../hooks/useLastViewed";
import { ProcessedImage } from "../../types";
import { cn } from "../../utils/cn";
import type { PageStatusView } from "../../utils/stages";
import { getThumbnailUrl } from "../../utils/url";
import { Button, IconButton, Menu, Mono, StageBar } from "../ui";
import { pageAttention } from "./ImageCard";

interface ListViewItemProps {
  image: ProcessedImage;
  status: PageStatusView;
  isSelected?: boolean;
  onToggleSelect?: () => void;
  onOpen: () => void;
  onOpenEditor: () => void;
  onTranslate: () => void;
  onCancel: () => void;
  onDelete: () => void;
  onSetStatus: (status: ProcessedImage["status"]) => void;
  readOnly?: boolean;
}

const toneText: Record<PageStatusView["tone"], string> = {
  neutral: "text-ink-3",
  accent: "text-action",
  ok: "text-ok",
  warn: "text-warn",
  danger: "text-shu",
};

/** One page as a compact row. */
const ListViewItem: React.FC<ListViewItemProps> = ({
  image,
  status,
  isSelected = false,
  onToggleSelect,
  onOpen,
  onOpenEditor,
  onTranslate,
  onCancel,
  onDelete,
  onSetStatus,
  readOnly = false,
}) => {
  const attention = status.active ? null : pageAttention(image);
  const { ref: rowRef, lastViewed } = useLastViewed<HTMLLIElement>(image.id);
  const pageNumber = `p.${String(image.sequenceNumber).padStart(3, "0")}`;
  const translateLabel =
    image.status === "completed" ? "Re-translate" : status.tone === "danger" ? "Retry" : "Translate";
  return (
    <li
      ref={rowRef}
      data-last-viewed={lastViewed || undefined}
      className={cn(
        "flex scroll-mt-20 items-center gap-2 rounded-panel border bg-page px-2 py-1.5 transition-colors duration-120 sm:gap-3",
        isSelected ? "border-action" : "border-line hover:border-ink-3",
        lastViewed && LAST_VIEWED_RING,
      )}
    >
      {onToggleSelect && (
        <IconButton
          label={`${isSelected ? "Unselect" : "Select"} ${image.fileName}`}
          size="sm"
          active={isSelected}
          onClick={onToggleSelect}
        >
          {isSelected ? <Check /> : <Square />}
        </IconButton>
      )}

      <button
        type="button"
        onClick={onOpen}
        aria-label={`Open ${image.fileName}`}
        className="h-14 w-10 shrink-0 cursor-zoom-in overflow-hidden rounded-chip bg-page-2"
      >
        <img
          src={getThumbnailUrl(image.originalKey, image.originalUrl, 120, 60)}
          alt=""
          loading="lazy"
          decoding="async"
          className="h-full w-full object-cover"
        />
      </button>

      <Mono className="hidden w-12 shrink-0 text-xs text-ink-3 sm:block">{pageNumber}</Mono>

      <span className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="truncate text-sm text-ink" title={image.fileName}>
          {image.fileName}
        </span>
        {/* A phone has no room for the wide columns: page number and stages go under the name. */}
        <span className="flex items-center gap-2 sm:hidden">
          <Mono className="text-xs text-ink-3">{pageNumber}</Mono>
          <StageBar stages={status.stages} size="sm" label={status.label} className="w-16" />
        </span>
      </span>

      {attention && attention.open > 0 && (
        <span className="flex shrink-0 items-center gap-1 text-xs text-warn" title={attention.detail}>
          <AlertTriangle aria-hidden="true" className="h-3.5 w-3.5" />
          <Mono>{attention.open}</Mono>
          <span className="sr-only">{attention.label}</span>
        </span>
      )}

      <span className="hidden shrink-0 sm:block">
        <StageBar stages={status.stages} size="sm" label={status.label} className="w-20" />
      </span>

      <span
        className={cn("hidden w-32 shrink-0 truncate text-xs sm:block", toneText[status.tone])}
        title={status.error || status.label}
      >
        {status.label}
      </span>

      <Mono className="hidden w-16 shrink-0 text-right text-xs text-ink-3 md:block">
        {image.cost ? `$${image.cost.toFixed(4)}` : ""}
      </Mono>

      {!readOnly && (
        <div className="flex shrink-0 items-center gap-1">
          {status.active ? (
            <Button size="sm" icon={<X />} onClick={onCancel} aria-label="Cancel" title="Cancel">
              <span className="hidden sm:inline">Cancel</span>
            </Button>
          ) : (
            <Button
              size="sm"
              variant={image.status === "completed" ? "ghost" : "primary"}
              icon={<Zap />}
              onClick={onTranslate}
              aria-label={translateLabel}
              title={translateLabel}
            >
              <span className="hidden sm:inline">{translateLabel}</span>
            </Button>
          )}
          <IconButton
            label="Open layout editor"
            size="sm"
            disabled={status.active}
            onClick={onOpenEditor}
          >
            <PencilRuler />
          </IconButton>
          <Menu
            items={[
              { label: "Mark ready", onSelect: () => onSetStatus("completed") },
              { label: "Mark not translated", onSelect: () => onSetStatus("idle") },
              { label: "Mark failed", onSelect: () => onSetStatus("error") },
              {
                label: "Delete page",
                icon: <Trash2 />,
                onSelect: onDelete,
                danger: true,
                separator: true,
              },
            ]}
            trigger={(props) => (
              <IconButton label="More" size="sm" {...props}>
                <MoreHorizontal />
              </IconButton>
            )}
          />
        </div>
      )}
    </li>
  );
};

export default React.memo(ListViewItem);
