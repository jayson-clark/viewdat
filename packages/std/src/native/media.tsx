import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { Image as RNImage, PixelRatio, Pressable, Text as RNText, View, type ViewStyle } from "react-native";
import type { ThemeValues } from "@viewdat/catalog";
import { a11yProps, useAppear, useEnv } from "@viewdat/react-native";
import { useLatest } from "@viewdat/react/internal";
import type { PartProps } from "../components.js";
import { at, glyphOf, gradientOf, mediaBox, radiusStyle, surfaceOf, toneOf, useLook, type BoxSize, type Level, type Props } from "../layout.js";
import { embedAllowed, useEmbedAllowed } from "../embed.js";
import { videoModule, webViewModule, type VideoModule } from "../optional.js";
import { focalCrop, pickSource, placeholderColor, placeholderImage, playback } from "../media.js";
import { useLinkDispatch } from "../link.js";
import type { Media, Video as VideoValue } from "../schema.js";
import type { StdOptions } from "../types.js";
import { FILL, nativeStyle, useLevel, usePlace, withGradient } from "./box.js";
import { typography } from "./text.js";

/** The blurred placeholder of an image, under it until it has loaded. */
function Blur({ m, loaded }: { m: Media; loaded: boolean }) {
  const uri = useMemo(() => placeholderImage(m), [m]);
  return uri && !loaded ? <RNImage source={{ uri }} resizeMode="cover" accessible={false} style={FILL} /> : null;
}

/** The image behind a Stack's content, under its overlay and then its gradient. */
export function Backdrop({ props, theme }: { props: Props; theme: ThemeValues }) {
  const m = props.backgroundImage as Media;
  const [box, setBox] = useState<BoxSize | null>(null);
  const level = useLevel(props, null);
  const gradient = gradientOf(theme, at(props.gradient, level));
  const overlay = at<number>(props.overlay, level) ?? 0;
  const crop = box && box.width > 0 && box.height > 0 ? focalCrop(box, m) : null;
  const [loaded, setLoaded] = useState(false);
  return (
    <View
      pointerEvents="none"
      onLayout={(e) => setBox(e.nativeEvent.layout)}
      style={{ ...FILL, overflow: "hidden", backgroundColor: placeholderColor(m), ...nativeStyle(radiusStyle(props, theme, level)) }}
    >
      <Blur m={m} loaded={loaded} />
      {crop && (
        <RNImage
          onLoad={() => setLoaded(true)}
          source={{ uri: pickSource(m, crop.width * PixelRatio.get()) }}
          resizeMode="stretch"
          style={{ position: "absolute", ...crop }}
          accessible={m.alt !== ""}
          accessibilityRole="image"
          accessibilityLabel={m.alt}
        />
      )}
      {overlay > 0 && <View style={{ ...FILL, backgroundColor: surfaceOf(theme, at(props.background, level) ?? "base"), opacity: overlay }} />}
      {gradient && <View style={withGradient({ ...FILL }, gradient) as ViewStyle} />}
    </View>
  );
}

export function Image({ props, events = {} }: PartProps<"Image">) {
  const theme = useLook();
  const { parent, level } = usePlace(props);
  const m = props.media as Media;
  const ref = useRef<any>(null);
  useAppear(ref, events.appear);
  // The widest rendered width so far (a smaller one never swaps in a lower resolution).
  const [width, setWidth] = useState(0);
  const ratio = at<number>(props.aspect, level) ?? m.width / m.height;
  const contain = at(props.fit, level) === "contain";
  const crop = width > 0 && !contain ? focalCrop({ width, height: width / ratio }, m) : null;
  const uri = pickSource(m, width * PixelRatio.get());
  const [loaded, setLoaded] = useState(false);
  const label = m.alt;
  return (
    <View
      ref={ref}
      onLayout={(e) => setWidth((prev) => Math.max(prev, e.nativeEvent.layout.width))}
      style={{ ...mediaBox(props, ratio, parent, theme, level), backgroundColor: placeholderColor(m) } as ViewStyle}
    >
      <Blur m={m} loaded={loaded} />
      {width > 0 && (
        <RNImage
          onLoad={() => setLoaded(true)}
          source={{ uri }}
          resizeMode={contain ? "contain" : "stretch"}
          style={crop ? { position: "absolute", ...crop } : { width: "100%", height: "100%" }}
          // An empty alt is a decorative image.
          accessible={label !== ""}
          accessibilityRole="image"
          accessibilityLabel={label}
          {...a11yProps(props)}
        />
      )}
    </View>
  );
}

type VideoEvents = { play?: (() => void) | undefined; end?: (() => void) | undefined; appear?: (() => void) | undefined };

/** The source a native player takes: an HLS stream if there is one (both platforms play it), else the first file it can play. */
function nativeSource(v: VideoValue): { uri: string; contentType?: string } {
  const hls = v.sources.find((s) => /mpegurl/i.test(s.type ?? "") || /\.m3u8(\?|$)/i.test(s.src));
  if (hls) return { uri: hls.src, contentType: "hls" };
  const file = v.sources.find((s) => !s.type || /^video\/(mp4|quicktime|webm)$/i.test(s.type)) ?? v.sources[0]!;
  return { uri: file.src };
}

/** A round play button over a video's poster. */
function PlayButton({ label, onPress }: { label: string; onPress: () => void }) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label || undefined}
      onPress={onPress}
      style={{ ...FILL, alignItems: "center", justifyContent: "center" }}
    >
      <View style={{ width: 56, height: 56, borderRadius: 28, alignItems: "center", justifyContent: "center", backgroundColor: "rgba(0, 0, 0, 0.55)" }}>
        {/* biome-ignore lint/correctness/noReactNativeRawText: inside a Text (RNText). */}
        <RNText style={{ color: "#ffffff", fontSize: 22, lineHeight: 24, marginLeft: 3 }}>{"▶"}</RNText>
      </View>
    </Pressable>
  );
}

/** A video's poster, filling its box. */
function Poster({ v, width }: { v: VideoValue; width: number }) {
  const m = v.poster;
  if (!m || width <= 0) return null;
  return <RNImage source={{ uri: pickSource(m, width * PixelRatio.get()) }} resizeMode="cover" accessible={false} style={FILL} />;
}

export function Video({ props, events = {} }: PartProps<"Video">) {
  const theme = useLook();
  const { parent, level } = usePlace(props);
  const v = props.video as VideoValue;
  const ref = useRef<any>(null);
  useAppear(ref, events.appear);
  const [width, setWidth] = useState(0);
  const expo = videoModule();
  return (
    <View
      ref={ref}
      onLayout={(e) => setWidth((prev) => Math.max(prev, e.nativeEvent.layout.width))}
      style={{ ...mediaBox(props, v.width / v.height, parent, theme, level), backgroundColor: "#000000" } as ViewStyle}
      {...a11yProps(props)}
    >
      {expo ? <ExpoVideo expo={expo} props={props} v={v} level={level} width={width} events={events} /> : <VideoLink v={v} width={width} />}
    </View>
  );
}

/** Without a video player: the poster, which opens the video (through `openUrl`, so the app's URL allowlist applies). */
function VideoLink({ v, width }: { v: VideoValue; width: number }) {
  const dispatch = useLinkDispatch();
  return (
    <>
      <Poster v={v} width={width} />
      <PlayButton label={v.alt} onPress={() => dispatch({ do: "openUrl", url: nativeSource(v).uri })} />
    </>
  );
}

function ExpoVideo({
  expo,
  props,
  v,
  level,
  width,
  events,
}: {
  expo: VideoModule;
  props: Props;
  v: VideoValue;
  level: Level;
  width: number;
  events: VideoEvents;
}) {
  const { autoplay, controls, muted } = playback(props, useEnv("reducedMotion") === true);
  const loop = !!props.loop;
  const source = useMemo(() => nativeSource(v), [v]);
  const player = expo.useVideoPlayer(source, (p) => {
    p.loop = loop;
    p.muted = muted;
    if (autoplay) p.play();
  });
  const [started, setStarted] = useState(autoplay);
  const wasAutoplay = useRef(autoplay);
  useLayoutEffect(() => {
    // The device says motion is reduced after the first render: an autoplayed video stops (before it is unmuted) and
    // goes back to its poster.
    if (wasAutoplay.current && !autoplay) {
      player.pause();
      player.currentTime = 0;
      setStarted(false);
    }
    wasAutoplay.current = autoplay;
    player.loop = loop;
    player.muted = muted;
  }, [player, loop, muted, autoplay]);
  const latest = useLatest(events);
  useLayoutEffect(() => {
    const playing = player.addListener("playingChange", ({ isPlaying }) => {
      if (!isPlaying) return;
      setStarted(true);
      latest.current.play?.();
    });
    const ended = player.addListener("playToEnd", () => latest.current.end?.());
    return () => {
      playing.remove();
      ended.remove();
    };
  }, [player]);
  return (
    <>
      <expo.VideoView
        player={player}
        nativeControls={controls && started}
        contentFit={at(props.fit, level) === "cover" ? "cover" : "contain"}
        allowsFullscreen
        accessible={v.alt !== ""}
        accessibilityLabel={v.alt || undefined}
        style={FILL}
      />
      {/* Until it first plays: the poster and a play button (the native controls would be under the poster). */}
      {!started && (
        <>
          <Poster v={v} width={width} />
          {controls && <PlayButton label={v.alt} onPress={() => player.play()} />}
        </>
      )}
    </>
  );
}

export function Embed({ props, events = {}, embeds }: PartProps<"Embed"> & { embeds: StdOptions["embeds"] }) {
  const theme = useLook();
  const { parent, level } = usePlace(props);
  const ref = useRef<any>(null);
  useAppear(ref, events.appear);
  const dispatch = useLinkDispatch();
  const web = webViewModule();
  const allowed = useEmbedAllowed(props.url, embeds);
  // A page the app doesn't allow is never loaded: the document can't put just any site in front of its users.
  if (!allowed) return null;
  const url = props.url as string;
  const box = mediaBox(props, 16 / 9, parent, theme, level);
  if (!web) {
    // Without a web view: a link to the page, opened through the app's URL allowlist.
    return (
      <Pressable
        ref={ref}
        accessibilityRole="link"
        onPress={() => dispatch({ do: "openUrl", url })}
        style={{ ...box, alignItems: "center", justifyContent: "center", padding: 16, backgroundColor: surfaceOf(theme, "sunken") } as ViewStyle}
        {...a11yProps(props)}
      >
        <RNText style={{ ...typography(theme, "label", "primary"), textAlign: "center", textDecorationLine: "underline" }}>{props.title as string}</RNText>
      </Pressable>
    );
  }
  return (
    <View ref={ref} style={box as ViewStyle} accessibilityLabel={props.title as string} {...a11yProps(props)}>
      <web.WebView
        source={{ uri: url }}
        style={{ flex: 1, backgroundColor: "transparent" }}
        originWhitelist={["https://*", "http://*"]}
        // The page moves within what the app allows; a link anywhere else opens outside it (through openUrl), as it
        // would from a frame on the web, where the page can't navigate the app.
        onShouldStartLoadWithRequest={(req: { url: string; isTopFrame?: boolean }) => {
          if (req.isTopFrame === false || req.url === "about:blank" || embedAllowed(req.url, embeds)) return true;
          dispatch({ do: "openUrl", url: req.url });
          return false;
        }}
        setSupportMultipleWindows={false}
        onOpenWindow={(e: { nativeEvent: { targetUrl: string } }) => dispatch({ do: "openUrl", url: e.nativeEvent.targetUrl })}
        allowsInlineMediaPlayback
        mediaPlaybackRequiresUserAction
        allowsFullscreenVideo
        nestedScrollEnabled
      />
    </View>
  );
}

export function Icon({ props, icons }: PartProps<"Icon"> & { icons: NonNullable<StdOptions["icons"]> }) {
  const theme = useLook();
  const level = useLevel(props, null);
  const Glyph = glyphOf(icons, props.name);
  if (!Glyph) return null;
  const size = props.size ?? 20;
  const color = toneOf(theme, at(props.tone, level)).color;
  // Decorative unless it has a label.
  const hidden = props.a11yLabel ? {} : { accessibilityElementsHidden: true, importantForAccessibility: "no-hide-descendants" as const };
  return (
    <View
      style={{ width: size, height: size, flexShrink: 0 }}
      {...(props.a11yLabel && { accessible: true, accessibilityRole: "image" as const })}
      {...hidden}
      {...a11yProps(props)}
    >
      <Glyph size={size} color={color} />
    </View>
  );
}
