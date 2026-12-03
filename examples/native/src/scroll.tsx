import { createContext, useCallback, useContext, useEffect, useMemo, useRef, type ReactNode } from "react";
import { ScrollView, type NativeScrollEvent, type ScrollViewInstance, type NativeSyntheticEvent, type StyleProp, type ViewStyle } from "react-native";
import { AppearViewport, notifyAppearScroll } from "@viewdat/react-native";

/** How close to the bottom (in points) counts as "end reached". */
const END_THRESHOLD = 600;

interface ScrollHost {
  /** Registers a callback (read through the ref, so it can change) for reaching the end. */
  onEnd(ref: { current: (() => void) | undefined }): () => void;
}

const ScrollHostContext = createContext<ScrollHost | null>(null);

/** The nearest vertical scroll container, if any (lists inside a Screen don't nest their own). */
export const useScrollHost = () => useContext(ScrollHostContext);

/** Calls `handler` when the nearest scroll container is scrolled near its end. */
export function useEndReached(host: ScrollHost | null, handler: (() => void) | undefined): void {
  const ref = useRef(handler);
  ref.current = handler;
  useEffect(() => host?.onEnd(ref), [host]);
}

/**
 * A vertical ScrollView that drives `useAppear` (via `notifyAppearScroll`, with its frame as the
 * `AppearViewport`)
 * and `endReached` for the lists inside it: it fires when scrolled within
 * END_THRESHOLD of the bottom, or when the content doesn't fill the view, at
 * most once per content height (new content re-arms it).
 */
export function ScrollHostView({
  children,
  style,
  contentStyle,
}: {
  children: ReactNode;
  style?: StyleProp<ViewStyle>;
  contentStyle?: StyleProp<ViewStyle>;
}): ReactNode {
  const handlers = useRef(new Set<{ current: (() => void) | undefined }>());
  const metrics = useRef({ offset: 0, layout: 0, content: 0, firedAt: -1 });
  const scroller = useRef<ScrollViewInstance>(null);

  const host = useMemo<ScrollHost>(
    () => ({
      onEnd(ref) {
        handlers.current.add(ref);
        return () => void handlers.current.delete(ref);
      },
    }),
    [],
  );

  const check = useCallback(() => {
    const m = metrics.current;
    if (m.layout === 0 || m.content === 0 || m.firedAt === m.content) return;
    if (m.offset + m.layout >= m.content - END_THRESHOLD) {
      m.firedAt = m.content;
      for (const h of [...handlers.current]) h.current?.();
    }
  }, []);

  const onScroll = useCallback(
    (e: NativeSyntheticEvent<NativeScrollEvent>) => {
      metrics.current.offset = e.nativeEvent.contentOffset.y;
      notifyAppearScroll();
      check();
    },
    [check],
  );

  return (
    <ScrollHostContext value={host}>
      <AppearViewport viewRef={scroller}>
        <ScrollView
          ref={scroller}
          style={style}
          contentContainerStyle={contentStyle}
          contentInsetAdjustmentBehavior="automatic"
          keyboardShouldPersistTaps="handled"
          keyboardDismissMode="interactive"
          scrollEventThrottle={16}
          onScroll={onScroll}
          onLayout={(e) => {
            metrics.current.layout = e.nativeEvent.layout.height;
            notifyAppearScroll();
            check();
          }}
          onContentSizeChange={(_w, h) => {
            metrics.current.content = h;
            notifyAppearScroll();
            check();
          }}
        >
          {children}
        </ScrollView>
      </AppearViewport>
    </ScrollHostContext>
  );
}
