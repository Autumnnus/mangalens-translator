import { create } from "zustand";
import { ConfirmConfig, ProcessedImage } from "../types";

interface UIState {
  // Modal States
  isSidebarOpen: boolean;
  isSettingsModalOpen: boolean;
  isUsageModalOpen: boolean;
  isCategoryModalOpen: boolean;
  isNewSeriesModalOpen: boolean;

  // Specific UI State
  editingSeriesId: string | null;
  defaultCategoryId: string | null;
  currentImageIndex: number;
  editorPage: number;
  selectedImage: ProcessedImage | null; // For modal view
  /** Page shown in the viewer last; stays set after the viewer closes. */
  lastViewedImageId: string | null;
  /** Page whose layout is open in the editor. */
  layoutEditorImage: ProcessedImage | null;
  /** Series whose migration panel is open. */
  migrationSeriesId: string | null;
  /** Series whose quick preview was opened last, marked in the sidebar tree. */
  lastPreviewedSeriesId: string | null;
  categoryInitialParentId: string | null;
  toasts: ToastMessage[];

  // Confirmation Modal
  confirmConfig: ConfirmConfig & { isOpen: boolean };

  // Actions
  toggleSidebar: (value?: boolean) => void;
  toggleSettingsModal: (value?: boolean) => void;
  toggleUsageModal: (value?: boolean) => void;
  toggleCategoryModal: (
    value?: boolean,
    initialParentId?: string | null,
  ) => void;
  toggleNewSeriesModal: (value?: boolean) => void;

  setEditingSeriesId: (id: string | null) => void;
  setDefaultCategoryId: (id: string | null) => void;
  setCurrentImageIndex: (index: number) => void;
  setEditorPage: (page: number) => void;
  setSelectedImage: (image: ProcessedImage | null) => void;
  openLayoutEditor: (image: ProcessedImage) => void;
  closeLayoutEditor: () => void;
  openMigration: (seriesId: string) => void;
  closeMigration: () => void;
  setLastPreviewedSeriesId: (id: string | null) => void;

  openConfirmModal: (config: ConfirmConfig) => void;
  closeConfirmModal: () => void;
  showToast: (
    message: string,
    type?: "success" | "error" | "info" | "warning",
    durationMs?: number,
  ) => void;
  dismissToast: (id: string) => void;
}

export interface ToastMessage {
  id: string;
  message: string;
  type: "success" | "error" | "info" | "warning";
}

const MAX_TOASTS = 4;

export const useUIStore = create<UIState>((set) => ({
  isSidebarOpen: false,
  isSettingsModalOpen: false,
  isUsageModalOpen: false,
  isCategoryModalOpen: false,
  isNewSeriesModalOpen: false,

  editingSeriesId: null,
  defaultCategoryId: null,
  currentImageIndex: 0,
  editorPage: 1,
  selectedImage: null,
  lastViewedImageId: null,
  layoutEditorImage: null,
  migrationSeriesId: null,
  lastPreviewedSeriesId: null,
  categoryInitialParentId: null,
  toasts: [],

  confirmConfig: {
    isOpen: false,
    title: "",
    message: "",
    onConfirm: () => {},
  },

  toggleSidebar: (value) =>
    set((state) => ({ isSidebarOpen: value ?? !state.isSidebarOpen })),
  toggleSettingsModal: (value) =>
    set((state) => ({
      isSettingsModalOpen: value ?? !state.isSettingsModalOpen,
    })),
  toggleUsageModal: (value) =>
    set((state) => ({
      isUsageModalOpen: value ?? !state.isUsageModalOpen,
    })),
  toggleCategoryModal: (value, initialParentId = null) =>
    set((state) => ({
      isCategoryModalOpen: value ?? !state.isCategoryModalOpen,
      categoryInitialParentId: initialParentId,
    })),
  toggleNewSeriesModal: (value) =>
    set((state) => ({
      isNewSeriesModalOpen: value ?? !state.isNewSeriesModalOpen,
    })),

  setEditingSeriesId: (id) => set({ editingSeriesId: id }),
  setDefaultCategoryId: (id) => set({ defaultCategoryId: id }),
  setCurrentImageIndex: (index) => set({ currentImageIndex: index }),
  setEditorPage: (page) => set({ editorPage: page }),
  setSelectedImage: (image) =>
    set(image ? { selectedImage: image, lastViewedImageId: image.id } : { selectedImage: null }),
  openLayoutEditor: (image) => set({ layoutEditorImage: image }),
  closeLayoutEditor: () => set({ layoutEditorImage: null }),
  openMigration: (seriesId) => set({ migrationSeriesId: seriesId }),
  closeMigration: () => set({ migrationSeriesId: null }),
  setLastPreviewedSeriesId: (id) => set({ lastPreviewedSeriesId: id }),

  openConfirmModal: (config) =>
    set({ confirmConfig: { ...config, isOpen: true } }),
  closeConfirmModal: () =>
    set((state) => ({
      confirmConfig: { ...state.confirmConfig, isOpen: false },
    })),

  showToast: (message, type = "info", durationMs = 5000) => {
    const id =
      typeof crypto !== "undefined" && "randomUUID" in crypto
        ? crypto.randomUUID()
        : `${Date.now()}_${Math.random().toString(36).slice(2)}`;

    // Keep at most 4 toasts on screen; drop the oldest when a 5th arrives.
    set((state) => ({
      toasts: [...state.toasts, { id, message, type }].slice(-MAX_TOASTS),
    }));

    setTimeout(() => {
      set((state) => ({
        toasts: state.toasts.filter((toast) => toast.id !== id),
      }));
    }, durationMs);
  },

  dismissToast: (id) =>
    set((state) => ({
      toasts: state.toasts.filter((toast) => toast.id !== id),
    })),
}));
