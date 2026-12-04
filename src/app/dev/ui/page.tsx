"use client";

import EditorBulkActions from "@/components/editor/EditorBulkActions";
import EditorToolbar, { PageFilter, ViewMode } from "@/components/editor/EditorToolbar";
import ImageCard from "@/components/editor/ImageCard";
import ListViewItem from "@/components/editor/ListViewItem";
import NoImagesState from "@/components/editor/NoImagesState";
import QueueDialog from "@/components/sidebar/QueueDialog";
import { QueuePanelView } from "@/components/sidebar/QueuePanel";
import ToastViewport from "@/components/ToastViewport";
import {
  Button,
  Checkbox,
  Chip,
  EmptyState,
  Field,
  IconButton,
  Input,
  Kbd,
  Menu,
  Modal,
  Mono,
  ProgressBar,
  SectionLabel,
  SegmentedControl,
  Select,
  Skeleton,
  Spinner,
  StageBar,
  Switch,
  Textarea,
} from "@/components/ui";
import { useSettingsStore } from "@/stores/useSettingsStore";
import { useUIStore } from "@/stores/useUIStore";
import { PageJobSummary, ProcessedImage, QueueJobView, QueueView } from "@/types";
import { describePageStatus } from "@/utils/stages";
import {
  Download,
  Library,
  MoreHorizontal,
  Moon,
  PencilRuler,
  Plus,
  Sun,
  Trash2,
  Zap,
} from "lucide-react";
import React, { useMemo, useState, useSyncExternalStore } from "react";

/**
 * Development gallery: renders the shared primitives and the editor page
 * components with fake data, without a database or login.
 *
 *   /dev/ui
 */

const pageSvg = (label: string) =>
  `data:image/svg+xml;utf8,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="600" viewBox="0 0 400 600">
      <rect width="400" height="600" fill="#f4f3ee"/>
      <rect x="18" y="18" width="364" height="260" fill="none" stroke="#1a1b1e" stroke-width="3"/>
      <rect x="18" y="300" width="170" height="282" fill="none" stroke="#1a1b1e" stroke-width="3"/>
      <rect x="212" y="300" width="170" height="282" fill="none" stroke="#1a1b1e" stroke-width="3"/>
      <ellipse cx="120" cy="110" rx="70" ry="42" fill="#fff" stroke="#1a1b1e" stroke-width="3"/>
      <ellipse cx="300" cy="400" rx="60" ry="38" fill="#fff" stroke="#1a1b1e" stroke-width="3"/>
      <text x="200" y="560" font-family="monospace" font-size="20" text-anchor="middle" fill="#8b8e95">${label}</text>
    </svg>`,
  )}`;

const makeImage = (
  index: number,
  status: ProcessedImage["status"],
  extra: Partial<ProcessedImage> = {},
): ProcessedImage => ({
  id: `img-${index}`,
  fileName: `vagabond_v12_c104_p${String(index).padStart(3, "0")}.jpg`,
  originalUrl: pageSvg(`p.${String(index).padStart(3, "0")}`),
  translatedUrl: status === "completed" ? pageSvg(`p.${String(index).padStart(3, "0")} · translated`) : null,
  status,
  sequenceNumber: index,
  cost: status === "completed" ? 0.0021 * index : undefined,
  usage:
    status === "completed"
      ? {
          promptTokenCount: 1820,
          candidatesTokenCount: 410,
          thoughtsTokenCount: 0,
          totalTokenCount: 2230,
          modelUsed: "gemini-3.1-flash-lite",
        }
      : undefined,
  ...extra,
});

const makeJob = (
  imageId: string,
  stage: PageJobSummary["stage"],
  extra: Partial<PageJobSummary> = {},
): PageJobSummary => ({
  id: `job-${imageId}`,
  imageId,
  seriesId: "series-1",
  provider: "ai",
  stage,
  attempts: 1,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  ...extra,
});

const makeQueueJob = (
  page: number,
  stage: PageJobSummary["stage"],
  extra: Partial<QueueJobView> = {},
): QueueJobView => ({
  ...makeJob(`q-${page}`, stage),
  id: `queue-job-${page}-${stage}`,
  seriesId: "series-1",
  seriesName: "Vagabond",
  fileName: `vagabond_v12_c104_p${String(page).padStart(3, "0")}.jpg`,
  pageNumber: page,
  ...extra,
});

const inMinutes = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();

/** Queue states for the sidebar panel and the dialog. */
const makeQueues = (): Record<string, QueueView> => {
  const queued = Array.from({ length: 31 }, (_, index) =>
    makeQueueJob(index + 7, "queued", {
      position: index + 1,
      ...(index >= 26
        ? { seriesId: "series-2", seriesName: "Blade of the Immortal, Vol. 3 (scanlation)", pageNumber: index - 25 }
        : {}),
    }),
  );
  const running = [makeQueueJob(5, "translating"), makeQueueJob(6, "detecting")];
  const recent = [
    makeQueueJob(4, "completed"),
    makeQueueJob(3, "failed", { error: "Reading: the model refused this page (safety filter). Try another reader model." }),
    makeQueueJob(2, "completed"),
    makeQueueJob(9, "cancelled", { seriesId: "series-2", seriesName: "Blade of the Immortal", error: "Cancelled by user" }),
  ];
  return {
    "Running + queued": { state: { paused: false, concurrency: 2 }, running, queued, recent },
    Paused: { state: { paused: true, concurrency: 2 }, running: running.slice(0, 1), queued: queued.slice(0, 8), recent },
    "Cooling down": {
      state: {
        paused: false,
        concurrency: 1,
        cooldown: {
          until: inMinutes(14),
          reason: "The models are busy: The model is overloaded. Please try again later. Fallback gemini-2.5-flash also failed: 503",
        },
      },
      running: [],
      queued: [
        makeQueueJob(5, "queued", {
          position: 1,
          error: "Waiting for the models, retrying in about 4 min: The model is overloaded. Please try again later.",
        }),
        ...queued.slice(0, 5).map((job, index) => ({ ...job, position: index + 2 })),
      ],
      recent,
    },
    "Empty with a failed row": { state: { paused: false, concurrency: 2 }, running: [], queued: [], recent: recent.slice(0, 2) },
    Empty: { state: { paused: false, concurrency: 2 }, running: [], queued: [], recent: [] },
  };
};

const subscribeNoop = () => () => {};

const Section: React.FC<{ title: string; children: React.ReactNode }> = ({ title, children }) => (
  <section className="flex flex-col gap-3 border-t border-line pt-6">
    <SectionLabel>{title}</SectionLabel>
    {children}
  </section>
);

export default function UiGalleryPage() {
  const theme = useSettingsStore((state) => state.theme);
  const setTheme = useSettingsStore((state) => state.setTheme);
  const showToast = useUIStore((state) => state.showToast);
  const [modalOpen, setModalOpen] = useState(false);
  const [filter, setFilter] = useState<PageFilter>("all");
  const [viewMode, setViewMode] = useState<ViewMode>("grid");
  const [switchOn, setSwitchOn] = useState(true);
  const [selected, setSelected] = useState<Set<string>>(new Set(["img-3"]));
  const [queues] = useState(makeQueues);
  // Queue times are formatted in the browser's locale: render them on the client only.
  const isClient = useSyncExternalStore(subscribeNoop, () => true, () => false);
  const [queueDialog, setQueueDialog] = useState<string | null>(null);
  const [toolbarQueue, setToolbarQueue] = useState<"none" | "running" | "paused" | "waiting">("running");

  const images = useMemo(
    () => [
      makeImage(1, "completed"),
      makeImage(2, "processing"),
      makeImage(3, "processing"),
      makeImage(4, "error"),
      makeImage(5, "idle"),
    ],
    [],
  );
  const jobs = useMemo(
    () =>
      new Map<string, PageJobSummary>([
        ["img-2", makeJob("img-2", "translating")],
        ["img-3", makeJob("img-3", "queued")],
        ["img-4", makeJob("img-4", "failed", { error: "The AI provider is busy; retrying in 30 s" })],
      ]),
    [],
  );

  if (process.env.NODE_ENV === "production") return null;

  const noop = () => {};
  const toggle = (id: string) =>
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const cardProps = (image: ProcessedImage, index: number) => ({
    image,
    index,
    total: images.length,
    status: describePageStatus(image, jobs.get(image.id)),
    isSelected: selected.has(image.id),
    onToggleSelect: () => toggle(image.id),
    onOpen: () => {
      // Open and close at once: leaves the "last viewed" ring on this page.
      useUIStore.getState().setSelectedImage(image);
      useUIStore.getState().setSelectedImage(null);
      showToast(`Open ${image.fileName}`, "info", 2500);
    },
    onOpenEditor: () => showToast("Open layout editor", "info", 2500),
    onTranslate: () => showToast(`${image.fileName}: queued.`, "success", 2500),
    onCancel: () => showToast(`${image.fileName}: cancelled.`, "info", 2500),
    onDelete: () => showToast("Delete page", "error", 2500),
    onSetStatus: (status: ProcessedImage["status"]) =>
      showToast(`${image.fileName}: marked ${status}.`, "success", 2500),
  });

  return (
    <main className="mx-auto flex max-w-[1200px] flex-col gap-8 px-6 py-8">
      <ToastViewport />
      <header className="flex items-center justify-between">
        <div>
          <h1 className="text-xl font-semibold">MangaLens UI gallery</h1>
          <p className="text-sm text-ink-2">Primitives and editor components with sample data.</p>
        </div>
        <IconButton
          label={theme === "light" ? "Switch to dark theme" : "Switch to light theme"}
          variant="secondary"
          onClick={() => setTheme(theme === "light" ? "dark" : "light")}
        >
          {theme === "light" ? <Moon /> : <Sun />}
        </IconButton>
      </header>

      <Section title="Buttons">
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="primary" icon={<Zap />}>Translate all</Button>
          <Button icon={<Plus />}>Add pages</Button>
          <Button variant="ghost">Clear filters</Button>
          <Button variant="danger" icon={<Trash2 />}>Delete</Button>
          <Button variant="primary" loading>Saving</Button>
          <Button disabled>Disabled</Button>
          <Button size="sm">Small</Button>
          <Button size="lg" variant="primary">Large</Button>
          <IconButton label="More" variant="secondary"><MoreHorizontal /></IconButton>
          <IconButton label="Edit layout"><PencilRuler /></IconButton>
          <IconButton label="Active" active><Zap /></IconButton>
          <IconButton label="Danger" variant="danger"><Trash2 /></IconButton>
          <Menu
            items={[
              { label: "Export backup", icon: <Download />, onSelect: noop },
              { label: "Delete all pages", icon: <Trash2 />, onSelect: noop, danger: true, separator: true },
            ]}
            trigger={(props) => <Button iconRight={<MoreHorizontal />} {...props}>Menu</Button>}
          />
          <Spinner className="text-action" />
        </div>
      </Section>

      <Section title="Inputs">
        <div className="grid max-w-2xl grid-cols-1 gap-4 sm:grid-cols-2">
          <Field label="Series title" required hint="Shown in the sidebar and reader.">
            {(ids) => <Input id={ids.id} placeholder="e.g. Vagabond" data-autofocus />}
          </Field>
          <Field label="Author" error="Author is required">
            {(ids) => <Input id={ids.id} invalid aria-describedby={ids.describedBy} />}
          </Field>
          <Field label="Target language">
            {(ids) => (
              <Select id={ids.id} defaultValue="English">
                <option>Turkish</option>
                <option>English</option>
                <option>Japanese</option>
              </Select>
            )}
          </Field>
          <Field label="Page" hint="Mono input for numbers">
            {(ids) => <Input id={ids.id} mono defaultValue="104" className="w-24" />}
          </Field>
          <Field label="Prompt guidelines" className="sm:col-span-2">
            {(ids) => <Textarea id={ids.id} placeholder="Keep sound effects in Japanese…" />}
          </Field>
          <Checkbox label="Verified adult content" description="Local OCR fallback stays disabled otherwise." />
          <Switch checked={switchOn} onChange={setSwitchOn} label="Gemini batch pricing" description="50%-priced asynchronous jobs." />
          <SegmentedControl
            label="View"
            value={viewMode}
            onChange={setViewMode}
            options={[
              { value: "grid", label: "Grid" },
              { value: "large", label: "Large" },
              { value: "list", label: "List" },
            ]}
          />
        </div>
      </Section>

      <Section title="Status">
        <div className="flex flex-wrap items-center gap-2">
          <Chip>Neutral</Chip>
          <Chip tone="accent">Running</Chip>
          <Chip tone="ok">Ready</Chip>
          <Chip tone="warn">Queued</Chip>
          <Chip tone="danger">Failed</Chip>
          <Chip active count={12} onClick={noop}>Filter chip</Chip>
          <Chip count={3} onClick={noop}>Failed</Chip>
          <Kbd>Ctrl</Kbd>
          <Kbd>Z</Kbd>
          <Mono>p.104 · $0.0123 · 12,340 tok</Mono>
        </div>
        <div className="grid max-w-xl grid-cols-2 gap-4">
          <StageBar stages={{ detect: "done", translate: "running", render: "idle" }} />
          <StageBar stages={{ detect: "done", translate: "done", render: "done" }} />
          <StageBar stages={{ detect: "queued", translate: "queued", render: "queued" }} />
          <StageBar stages={{ detect: "failed", translate: "failed", render: "failed" }} />
          <ProgressBar value={104} max={327} />
          <ProgressBar value={3} max={10} tone="danger" />
          <Skeleton className="h-8" />
          <Skeleton className="h-8 w-1/2" />
        </div>
      </Section>

      <Section title="Editor toolbar">
        <EditorToolbar
          counts={{ all: 18, running: 2, failed: 1, done: 11, idle: 4 }}
          filter={filter}
          onFilterChange={setFilter}
          viewMode={viewMode}
          onViewModeChange={setViewMode}
          isProcessingAll={toolbarQueue !== "none"}
          canTranslateAll
          onTranslateAll={() => showToast("18 pages queued. The server keeps working if you close this tab.", "success", 4000)}
          concurrency={2}
          onConcurrencyChange={(value) => showToast(`×${value}: pages translated at once.`, "info", 2500)}
          seriesQueue={
            toolbarQueue === "none"
              ? undefined
              : {
                  active: 24,
                  paused: toolbarQueue === "paused",
                  waitingUntil: toolbarQueue === "waiting" ? inMinutes(12) : undefined,
                }
          }
          onPauseQueue={() => setToolbarQueue("paused")}
          onResumeQueue={() => setToolbarQueue("running")}
          onStopSeries={() => setToolbarQueue("none")}
          onUpload={noop}
          isUploading={false}
          migrationCount={4}
          onOpenMigration={noop}
          onWipe={() => showToast("Delete all pages", "error", 2500)}
          onSelectPage={() => setSelected(new Set(images.map((image) => image.id)))}
          isViewOnly={false}
        />
        <SegmentedControl
          label="Toolbar queue state"
          size="sm"
          value={toolbarQueue}
          onChange={setToolbarQueue}
          options={[
            { value: "none", label: "Idle" },
            { value: "running", label: "Running" },
            { value: "paused", label: "Paused" },
            { value: "waiting", label: "Waiting" },
          ]}
        />
        <EditorBulkActions
          selectedCount={selected.size}
          totalCount={images.length}
          isPageSelected={selected.size === images.length}
          onTogglePage={() =>
            setSelected(selected.size === images.length ? new Set() : new Set(images.map((image) => image.id)))
          }
          onSelectAll={() => setSelected(new Set(images.map((image) => image.id)))}
          onClear={() => setSelected(new Set())}
          onStatusChange={(status) => showToast(`${selected.size} pages marked ${status}.`, "success", 2500)}
          onTranslate={noop}
          onDelete={noop}
        />
      </Section>

      <Section title="Queue panel and dialog">
        <div className="flex flex-wrap items-start gap-4">
          {isClient && Object.entries(queues).map(([name, view]) => (
            <div key={name} className="flex w-[264px] flex-col gap-1">
              <p className="text-xs text-ink-3">{name}</p>
              <div className="rounded-panel border border-line bg-page">
                <QueuePanelView
                  view={view}
                  activeSeriesId="series-1"
                  onOpenDialog={() => setQueueDialog(name)}
                  onPause={() => showToast("Queue paused.", "info", 2500)}
                  onResume={() => showToast("Queue resumed.", "info", 2500)}
                  onCancelAll={() => showToast("Cancel all (confirm dialog in the app).", "error", 2500)}
                  onCancelJob={(job) => showToast(`${job.fileName}: cancelled.`, "info", 2500)}
                />
              </div>
              <div className="w-14 rounded-panel border border-line bg-page">
                <QueuePanelView
                  view={view}
                  collapsed
                  onOpenDialog={() => setQueueDialog(name)}
                  onPause={noop}
                  onResume={noop}
                  onCancelAll={noop}
                  onCancelJob={noop}
                />
              </div>
            </div>
          ))}
        </div>
        {queueDialog && queues[queueDialog] && (
          <QueueDialog
            open
            onClose={() => setQueueDialog(null)}
            view={queues[queueDialog]}
            activeSeriesId="series-1"
            onPause={() => showToast("Queue paused.", "info", 2500)}
            onResume={() => showToast("Queue resumed.", "info", 2500)}
            onCancelAll={() => showToast("Cancel all (confirm dialog in the app).", "error", 2500)}
            onCancelJob={(job) => showToast(`${job.fileName}: cancelled.`, "info", 2500)}
          />
        )}
      </Section>

      <Section title="Page cards">
        <ul className="grid grid-cols-1 gap-3 min-[480px]:grid-cols-2 md:grid-cols-3 lg:grid-cols-5">
          {images.map((image, index) => (
            <ImageCard key={image.id} {...cardProps(image, index)} onMove={noop} developerMode />
          ))}
        </ul>
        <ul className="grid grid-cols-1 gap-4 md:grid-cols-2">
          {images.slice(0, 2).map((image, index) => (
            <ImageCard key={image.id} {...cardProps(image, index)} onMove={noop} developerMode large />
          ))}
        </ul>
      </Section>

      <Section title="Page rows">
        <ul className="flex flex-col gap-1">
          {images.map((image, index) => (
            <ListViewItem key={image.id} {...cardProps(image, index)} />
          ))}
        </ul>
      </Section>

      <Section title="Empty states">
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          <EmptyState
            icon={<Library />}
            title="No series selected"
            description="Pick a series from the list, or create a new one to start translating."
            action={<Button variant="primary" icon={<Plus />}>New series</Button>}
          />
          <NoImagesState seriesName="Vagabond" onUpload={noop} />
        </div>
      </Section>

      <Section title="Overlays">
        <div className="flex flex-wrap gap-2">
          <Button onClick={() => setModalOpen(true)}>Open modal</Button>
          <Button onClick={() => showToast("Settings saved.", "success")}>Success toast</Button>
          <Button onClick={() => showToast("Could not reach the server. Try again.", "error")}>Error toast</Button>
          <Button onClick={() => showToast("3 pages queued.", "info")}>Info toast</Button>
          <Button onClick={() => showToast("Gemini is busy; retrying in 30 s.", "warning")}>Warning toast</Button>
        </div>
        <Modal
          open={modalOpen}
          onClose={() => setModalOpen(false)}
          title="Edit series"
          description="Names, credits and category."
          icon={<PencilRuler />}
          footer={
            <>
              <Button onClick={() => setModalOpen(false)}>Cancel</Button>
              <Button variant="primary" onClick={() => setModalOpen(false)}>Save changes</Button>
            </>
          }
        >
          <div className="flex flex-col gap-4">
            <Field label="Series title" required>
              {(ids) => <Input id={ids.id} defaultValue="Vagabond" />}
            </Field>
            <div className="grid grid-cols-2 gap-4">
              <Field label="Author">{(ids) => <Input id={ids.id} defaultValue="Takehiko Inoue" />}</Field>
              <Field label="Group">{(ids) => <Input id={ids.id} />}</Field>
            </div>
          </div>
        </Modal>
      </Section>
    </main>
  );
}
