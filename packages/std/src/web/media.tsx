import { useContext, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from "react";
import type { ThemeValues } from "@viewdat/catalog";
import { a11yProps, useAppear, useEnv } from "@viewdat/react-dom";
import type { PartProps } from "../components.js";
import { anyAbove, at, glyphOf, gradientOf, mediaBox, ParentContext, surfaceOf, toneOf, useLook, type Props, type Style } from "../layout.js";
import { useEmbedAllowed } from "../embed.js";
import { focalPosition, pickSource, placeholderColor, placeholderImage, playback } from "../media.js";
import { useLatest } from "@viewdat/react/internal";
import { isBreakpointMap } from "@viewdat/catalog/runtime";
import type { Media, Video as VideoValue } from "../schema.js";
import type { StdOptions } from "../types.js";
import { BEHIND_CLASS, useBox } from "./box.js";

/** The widest device pixel width `ref` has had (0 until it is measured): a smaller size never swaps in a lower resolution. */
function usePixels(ref: RefObject<HTMLElement | null>, width: (el: HTMLElement) => number): number {
  const [pixels, setPixels] = useState(0);
  const widthRef = useLatest(width);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => setPixels((prev) => Math.max(prev, Math.ceil(widthRef.current(el) * (window.devicePixelRatio || 1))));
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return pixels;
}

/**
 * The source of an image in `ref`, at `width` CSS px. Until it is measured (server render, first paint) the browser
 * chooses from `srcSet`; then it is the one for the measured size, and a smaller size never swaps in a lower resolution.
 */
function useSource(ref: RefObject<HTMLElement | null>, m: Media, width: (el: HTMLElement) => number) {
  const pixels = usePixels(ref, width);
  const srcSet = m.sources?.length ? [...m.sources, { width: m.width, src: m.src }].map((s) => `${s.src} ${s.width}w`).join(", ") : undefined;
  return pixels > 0 || !srcSet ? { src: pickSource(m, pixels) } : { src: m.src, srcSet, sizes: "100vw" };
}

/**
 * The blurred placeholder of an image in `ref`, as background styles for it: decoded after hydration (server output
 * has the average color, and so the first paint and hydration agree), and gone once the image has loaded.
 */
function useBlur(ref: RefObject<HTMLImageElement | null>, m: Media, position: string) {
  const [blur, setBlur] = useState<string | undefined>();
  const [loaded, setLoaded] = useState(false);
  useLayoutEffect(() => {
    if (ref.current?.complete && ref.current.naturalWidth > 0) setLoaded(true);
    else setBlur(placeholderImage(m));
  }, [ref, m]);
  const style: CSSProperties | undefined =
    blur && !loaded ? { backgroundImage: `url("${blur}")`, backgroundSize: "cover", backgroundPosition: position } : undefined;
  return { style, onLoad: () => setLoaded(true) };
}

const LAYER: Style = { position: "absolute", inset: 0, zIndex: -1, width: "100%", height: "100%", borderRadius: "inherit" };

/** The image behind a Stack's content, under its overlay and then its gradient. */
export function Backdrop({ props, theme }: { props: Props; theme: ThemeValues }) {
  const m = props.backgroundImage as Media;
  const ref = useRef<HTMLImageElement>(null);
  const gradient = useBox(props, null, (l) => ({ ...LAYER, backgroundImage: gradientOf(theme, at(props.gradient, l)) ?? "none" }));
  const overlay = useBox(props, null, (l) => ({
    ...LAYER,
    background: surfaceOf(theme, at(props.background, l) ?? "base"),
    opacity: at(props.overlay, l) ?? 0,
  }));
  // It covers the Stack, so a tall one shows the image wider than itself.
  const source = useSource(ref, m, (el) => Math.max(el.clientWidth, (el.clientHeight * m.width) / m.height));
  const blur = useBlur(ref, m, focalPosition(m));
  const layer = LAYER as CSSProperties;
  return (
    <>
      <img
        ref={ref}
        {...source}
        alt={m.alt}
        decoding="async"
        className={BEHIND_CLASS}
        onLoad={blur.onLoad}
        style={{ ...layer, objectFit: "cover", objectPosition: focalPosition(m), background: placeholderColor(m), ...blur.style }}
      />
      {anyAbove(props.overlay, 0) && (
        <>
          {overlay.sheet}
          <div aria-hidden="true" className={`${BEHIND_CLASS} ${overlay.className ?? ""}`.trim()} style={overlay.style} />
        </>
      )}
      {props.gradient !== undefined && (
        <>
          {gradient.sheet}
          <div aria-hidden="true" className={`${BEHIND_CLASS} ${gradient.className ?? ""}`.trim()} style={gradient.style} />
        </>
      )}
    </>
  );
}

const IMAGE: Style = { position: "absolute", inset: 0, width: "100%", height: "100%" };

export function Image({ props, events = {} }: PartProps<"Image">) {
  const theme = useLook();
  const parent = useContext(ParentContext);
  const m = props.media as Media;
  const ref = useRef<HTMLDivElement>(null);
  const img = useRef<HTMLImageElement>(null);
  useAppear(ref, events.appear);
  const sourced = useSource(ref, m, (el) => el.clientWidth);
  const blur = useBlur(img, m, focalPosition(m));
  const box = useBox(props, parent, (l) => ({
    position: "relative",
    ...mediaBox(props, `${m.width} / ${m.height}`, parent, theme, l),
    ...(placeholderColor(m) && { background: placeholderColor(m)! }),
  }));
  const fit = useBox(props, null, (l) => ({ ...IMAGE, objectFit: at<string>(props.fit, l) ?? "cover", objectPosition: focalPosition(m) }));
  return (
    <>
      {box.sheet}
      {fit.sheet}
      <div ref={ref} className={box.className} style={box.style}>
        <img
          ref={img}
          {...sourced}
          alt={m.alt}
          loading={props.priority ? "eager" : "lazy"}
          decoding="async"
          {...(props.priority && { fetchPriority: "high" as const })}
          className={fit.className}
          onLoad={blur.onLoad}
          style={blur.style ? { ...fit.style, ...blur.style } : fit.style}
          {...a11yProps(props)}
        />
      </div>
    </>
  );
}

const VIDEO_WIDTH = (el: HTMLElement) => el.clientWidth;

// Before the page has hydrated (or on a page that never does), the browser plays an `autoplay` video by itself, so
// motion is honored in CSS: for users who reduce it, the video is hidden under a still of its poster. Once hydrated,
// the device's `reducedMotion` decides, and the video has no `autoplay` for them (and its controls).
const VIDEO_CSS =
  ".viewdat-std-video-still{display:none}" +
  "@media (prefers-reduced-motion:reduce){.viewdat-std-video-auto>video{visibility:hidden}.viewdat-std-video-auto>.viewdat-std-video-still{display:block}}";

export function Video({ props, events = {} }: PartProps<"Video">) {
  const theme = useLook();
  const parent = useContext(ParentContext);
  const v = props.video as VideoValue;
  const ref = useRef<HTMLDivElement>(null);
  const player = useRef<HTMLVideoElement>(null);
  useAppear(ref, events.appear);
  const { autoplay, controls, muted } = playback(props, useEnv("reducedMotion") === true);
  const pixels = usePixels(ref, VIDEO_WIDTH);
  const box = useBox(props, parent, (l) => ({
    position: "relative",
    ...mediaBox(props, `${v.width} / ${v.height}`, parent, theme, l),
    background: "#000000",
  }));
  const fit = useBox(props, null, (l) => ({ ...IMAGE, objectFit: at<string>(props.fit, l) ?? "contain" }));
  // `muted` is also a prop, so server output has the attribute and a page that never hydrates still autoplays (a
  // browser refuses to autoplay one with sound). A video React creates on the client gets it as a property, so it plays here.
  const wasAutoplay = useRef(autoplay);
  useLayoutEffect(() => {
    const el = player.current;
    if (!el) return;
    el.muted = muted;
    if (autoplay) {
      if (el.paused) el.play()?.catch(() => {});
    } else if (wasAutoplay.current && (!el.paused || el.currentTime > 0)) {
      // It autoplayed before the device said motion is reduced (server output, hydration): back to the poster.
      el.load();
    }
    wasAutoplay.current = autoplay;
  }, [autoplay, muted]);
  const poster = v.poster ? pickSource(v.poster, pixels || v.poster.width) : undefined;
  return (
    <>
      {box.sheet}
      {fit.sheet}
      {autoplay && (
        <style href="viewdat-std-video" precedence="viewdat">
          {VIDEO_CSS}
        </style>
      )}
      <div ref={ref} className={autoplay ? `${box.className ?? ""} viewdat-std-video-auto`.trim() : box.className} style={box.style}>
        <video
          ref={player}
          className={fit.className}
          style={fit.style}
          poster={poster}
          preload={autoplay ? "auto" : "metadata"}
          playsInline
          controls={controls}
          loop={!!props.loop}
          muted={muted}
          autoPlay={autoplay}
          // Captions from another origin load only with CORS.
          crossOrigin={v.captions?.length ? "anonymous" : undefined}
          onPlay={events.play}
          onEnded={events.end}
          {...(v.alt ? { "aria-label": v.alt } : !controls && { "aria-hidden": true })}
          {...a11yProps(props)}
        >
          {v.sources.map((source) => (
            <source key={source.src} src={source.src} type={source.type} />
          ))}
          {v.captions?.map((c) => (
            <track key={c.src} kind="captions" src={c.src} srcLang={c.lang} label={c.label} default={c.default} />
          ))}
        </video>
        {autoplay && poster && (
          // The still shown instead to users who reduce motion, until the page hydrates: lazy, so no one else loads it.
          <img src={poster} alt="" aria-hidden="true" loading="lazy" className={`viewdat-std-video-still ${fit.className ?? ""}`.trim()} style={fit.style} />
        )}
      </div>
    </>
  );
}

/**
 * What an embedded page may do: run scripts in its own origin, submit forms, open popups (a map's "open in Maps"),
 * which leave the sandbox, and play fullscreen. Never navigate the app's page.
 */
const EMBED_SANDBOX = "allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-presentation";

const EMBED_ALLOW = "fullscreen; picture-in-picture; encrypted-media";

export function Embed({ props, events = {}, embeds }: PartProps<"Embed"> & { embeds: StdOptions["embeds"] }) {
  const theme = useLook();
  const parent = useContext(ParentContext);
  const ref = useRef<HTMLIFrameElement>(null);
  useAppear(ref, events.appear);
  const box = useBox(props, parent, (l) => ({ display: "block", border: 0, ...mediaBox(props, "16 / 9", parent, theme, l) }));
  const allowed = useEmbedAllowed(props.url, embeds);
  // A page the app doesn't allow is never loaded: the document can't put just any site in front of its users.
  if (!allowed) return null;
  return (
    <>
      {box.sheet}
      <iframe
        ref={ref}
        src={props.url}
        title={props.title}
        className={box.className}
        style={box.style}
        sandbox={EMBED_SANDBOX}
        allow={EMBED_ALLOW}
        allowFullScreen
        loading="lazy"
        referrerPolicy="strict-origin-when-cross-origin"
        {...a11yProps(props)}
      />
    </>
  );
}

export function Icon({ props, icons }: PartProps<"Icon"> & { icons: NonNullable<StdOptions["icons"]> }) {
  const theme = useLook();
  const size = props.size ?? 20;
  // A tone that changes with the breakpoint is the element's CSS color, which the glyph follows as `currentColor`.
  const box = useBox(props, null, (l) => ({ display: "inline-flex", flexShrink: 0, width: size, height: size, color: toneOf(theme, at(props.tone, l)).color }));
  const Glyph = glyphOf(icons, props.name);
  if (!Glyph) return null;
  const color = isBreakpointMap(props.tone) ? "currentColor" : toneOf(theme, props.tone).color;
  const attrs = a11yProps(props);
  // Decorative unless it has a label.
  return (
    <>
      {box.sheet}
      <span {...(props.a11yLabel ? { role: "img" } : { "aria-hidden": true })} {...attrs} className={box.className} style={box.style}>
        <Glyph size={size} color={color} />
      </span>
    </>
  );
}
