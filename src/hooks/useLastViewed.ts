import { useEffect, useRef } from "react";
import { useUIStore } from "../stores/useUIStore";

/**
 * Marks the page that was open in the viewer last. When the viewer closes,
 * that page is scrolled into view, so the place in a long chapter is not lost
 * after paging through the viewer.
 */
export const useLastViewed = <T extends HTMLElement>(imageId: string) => {
  const ref = useRef<T>(null);
  const lastViewed = useUIStore((state) => state.lastViewedImageId === imageId);
  const viewerOpen = useUIStore((state) => state.selectedImage !== null);

  useEffect(() => {
    if (lastViewed && !viewerOpen) ref.current?.scrollIntoView({ block: "nearest" });
  }, [lastViewed, viewerOpen]);

  return { ref, lastViewed };
};

/** Ring around the last viewed page; selection keeps its own border colour. */
export const LAST_VIEWED_RING = "ring-2 ring-action ring-offset-2 ring-offset-paper";
