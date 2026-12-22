import { useContext, useRef, useState, type ReactNode } from "react";
import { ActivityIndicator, Modal, Platform, Pressable, ScrollView, Switch as RNSwitch, Text as RNText, TextInput, View, type ViewStyle } from "react-native";
import type { ThemeValues } from "@viewdat/catalog";
import { a11yProps, useAppear } from "@viewdat/react-native";
import { ThemeContext } from "@viewdat/react/internal";
import type { PartProps } from "../components.js";
import { at, radiusOf, sizeStyle, spacing, surfaceOf, toneOf, useLook, type Props } from "../layout.js";
import { clampDate, formatDate, parseDate } from "../date.js";
import { datePickerModule } from "../optional.js";
import type { StdOptions } from "../types.js";
import { usePlace } from "./box.js";
import { typography } from "./text.js";

export function Button({ props, events = {}, icons }: PartProps<"Button"> & { icons: NonNullable<StdOptions["icons"]> }) {
  const theme = useLook();
  const { parent, level } = usePlace(props);
  const ref = useRef<any>(null);
  useAppear(ref, events.appear);
  const tone = toneOf(theme, at(props.tone, level) ?? "primary");
  const variant = at<string>(props.variant, level) ?? "solid";
  const inert = props.disabled || props.busy;
  const fg = variant === "solid" ? tone.onColor : tone.color;
  const size = sizeStyle(props, parent, theme, level);
  const Glyph = props.icon ? icons[props.icon] : undefined;
  return (
    <Pressable
      ref={ref}
      disabled={inert}
      onPress={events.press}
      accessibilityRole="button"
      accessibilityState={{ disabled: !!inert, busy: !!props.busy }}
      style={({ pressed }) => [
        {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          gap: spacing(theme, "sm"),
          // The minimum comfortable touch target.
          minHeight: 44,
          paddingHorizontal: spacing(theme, "md"),
          borderRadius: radiusOf(theme, "md"),
          borderWidth: 1,
          borderColor: variant === "outline" ? tone.color : "transparent",
          backgroundColor: variant === "solid" ? tone.color : "transparent",
          opacity: props.disabled ? 0.5 : pressed ? 0.75 : 1,
        },
        size,
      ]}
      {...a11yProps(props)}
    >
      {props.busy ? <ActivityIndicator size="small" color={fg} /> : Glyph && <Glyph size={16} color={fg} />}
      <RNText style={{ ...typography(theme, "label"), color: fg }}>{props.label}</RNText>
    </Pressable>
  );
}

function Validation({ text, theme }: { text: string | undefined; theme: ThemeValues }) {
  return text ? (
    <RNText accessibilityLiveRegion="polite" style={typography(theme, "caption", "danger")}>
      {text}
    </RNText>
  ) : null;
}

/** The box of a text field, a select, and a date field. */
const fieldBox = (theme: ThemeValues, error: string | undefined): ViewStyle => ({
  paddingHorizontal: spacing(theme, "md"),
  paddingVertical: spacing(theme, "sm"),
  minHeight: 44,
  borderRadius: radiusOf(theme, "md"),
  borderWidth: 1,
  borderColor: error ? toneOf(theme, "danger").color : surfaceOf(theme, "border"),
  backgroundColor: surfaceOf(theme, "base"),
});

/** A labelled field: its label, the control, and its validation message, laid out in its parent like any node. */
function Field({ props, children }: { props: Props; children: ReactNode }) {
  const theme = useLook();
  const { parent, level } = usePlace(props);
  return (
    <View style={{ gap: spacing(theme, "xs") ?? 0, ...sizeStyle(props, parent, theme, level) } as ViewStyle}>
      {props.label && <RNText style={typography(theme, "label")}>{props.label}</RNText>}
      {children}
      <Validation text={props.error} theme={theme} />
    </View>
  );
}

/** A field that opens a choice: a pressable box showing the value, and `children`, the dialog it opens. */
function Picker({
  props,
  shown,
  dead,
  onOpen,
  expanded,
  children,
}: {
  props: Props;
  /** The text in the box: the value, else the placeholder (muted). */
  shown: string | undefined;
  dead: boolean;
  onOpen: () => void;
  expanded: boolean;
  children?: ReactNode;
}) {
  const theme = useLook();
  return (
    <Field props={props}>
      <Pressable
        disabled={dead}
        onPress={onOpen}
        accessibilityRole="combobox"
        accessibilityLabel={props.label}
        accessibilityValue={shown === undefined ? undefined : { text: shown }}
        accessibilityHint={props.error}
        accessibilityState={{ disabled: dead, expanded }}
        style={{ ...fieldBox(theme, props.error), flexDirection: "row", alignItems: "center", gap: spacing(theme, "sm"), opacity: dead ? 0.5 : 1 }}
        {...a11yProps(props)}
      >
        <RNText numberOfLines={1} style={{ ...typography(theme, "body", shown === undefined ? "muted" : undefined), flex: 1 }}>
          {shown ?? props.placeholder ?? ""}
        </RNText>
        {/* biome-ignore lint/correctness/noReactNativeRawText: inside a Text (RNText). */}
        <RNText style={typography(theme, "body", "muted")}>{"▾"}</RNText>
      </Pressable>
      {children}
    </Field>
  );
}

/** A dialog over the screen (closed by its backdrop and the back button), with `title` and `children`. */
function Dialog({ open, onClose, title, children }: { open: boolean; onClose: () => void; title?: string; children: ReactNode }) {
  const theme = useLook();
  return (
    <Modal visible={open} transparent animationType="fade" onRequestClose={onClose} supportedOrientations={["portrait", "landscape"]}>
      <Pressable
        accessible={false}
        onPress={onClose}
        style={{ flex: 1, alignItems: "center", justifyContent: "center", backgroundColor: "rgba(0, 0, 0, 0.4)" }}
      >
        {/* Presses inside the dialog stay in it. */}
        <Pressable
          accessible={false}
          accessibilityViewIsModal
          style={{
            width: "85%",
            maxWidth: 420,
            maxHeight: "70%",
            paddingVertical: spacing(theme, "sm"),
            borderRadius: radiusOf(theme, "lg"),
            backgroundColor: surfaceOf(theme, "base"),
          }}
        >
          {title && (
            <RNText
              accessibilityRole="header"
              style={{ ...typography(theme, "label", "muted"), paddingHorizontal: spacing(theme, "md"), paddingVertical: spacing(theme, "sm") }}
            >
              {title}
            </RNText>
          )}
          {children}
        </Pressable>
      </Pressable>
    </Modal>
  );
}

export function Select({ props, bind = {}, events = {} }: PartProps<"Select">) {
  const theme = useLook();
  const [open, setOpen] = useState(false);
  const options: { value: string; label: string; disabled?: boolean }[] = props.options ?? [];
  const chosen = options.find((o) => o.value === props.value);
  const pick = (value: string) => {
    setOpen(false);
    if (value === props.value) return;
    bind.value?.(value);
    events.change?.();
  };
  return (
    <Picker props={props} shown={chosen?.label} dead={!!props.disabled || !bind.value} onOpen={() => setOpen(true)} expanded={open}>
      <Dialog open={open} onClose={() => setOpen(false)} title={props.label}>
        <ScrollView>
          {options.map((o) => {
            const on = o.value === props.value;
            return (
              <Pressable
                key={o.value}
                disabled={o.disabled}
                onPress={() => pick(o.value)}
                accessibilityRole="radio"
                accessibilityState={{ checked: on, disabled: !!o.disabled }}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  minHeight: 44,
                  paddingHorizontal: spacing(theme, "md"),
                  gap: spacing(theme, "sm"),
                  opacity: o.disabled ? 0.5 : 1,
                }}
              >
                <RNText style={{ ...typography(theme, "body", on ? "primary" : undefined), flex: 1 }}>{o.label}</RNText>
                {/* biome-ignore lint/correctness/noReactNativeRawText: inside a Text (RNText). */}
                {on && <RNText style={typography(theme, "body", "primary")}>{"✓"}</RNText>}
              </Pressable>
            );
          })}
        </ScrollView>
      </Dialog>
    </Picker>
  );
}

export function DateField({ props, bind = {}, events = {} }: PartProps<"DateField">) {
  const theme = useLook();
  const scheme = useContext(ThemeContext)?.scheme ?? "light";
  const picker = datePickerModule();
  const [draft, setDraft] = useState<Date | null>(null);
  const value = parseDate(props.value);
  const min = parseDate(props.min);
  const max = parseDate(props.max);
  const dead = !!props.disabled || !bind.value;
  const commit = (date: Date) => {
    const next = formatDate(date);
    if (next === props.value) return;
    bind.value?.(next);
    events.change?.();
  };
  if (!picker) return <DateText props={props} bind={bind} events={events} />;
  const start = clampDate(value ?? new Date(), min, max);
  const open = () => {
    // Android has a system dialog; iOS shows the calendar in a dialog of ours.
    if (Platform.OS === "android" && picker.DateTimePickerAndroid)
      picker.DateTimePickerAndroid.open({
        value: start,
        mode: "date",
        ...(min && { minimumDate: min }),
        ...(max && { maximumDate: max }),
        onChange: (event: { type: string }, date?: Date) => event.type === "set" && date && commit(date),
      });
    else setDraft(start);
  };
  const Calendar = picker.default;
  // Choosing a day is the answer (std has no words of its own for a Done button); the backdrop closes it unchanged.
  return (
    <Picker
      props={props}
      shown={value?.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" })}
      dead={dead}
      onOpen={open}
      expanded={draft !== null}
    >
      <Dialog open={draft !== null} onClose={() => setDraft(null)} title={props.label}>
        {draft && (
          <Calendar
            value={draft}
            mode="date"
            display="inline"
            themeVariant={scheme}
            accentColor={toneOf(theme, "primary").color}
            {...(min && { minimumDate: min })}
            {...(max && { maximumDate: max })}
            onChange={(event: { type?: string } | undefined, date?: Date) => {
              if (!date || event?.type === "dismissed") return;
              setDraft(null);
              commit(date);
            }}
          />
        )}
      </Dialog>
    </Picker>
  );
}

/** A date typed as `YYYY-MM-DD`, without a date picker: written to the value once it is a date (or empty). */
function DateText({
  props,
  bind,
  events,
}: {
  props: Props;
  bind: { value?: ((v: string) => void) | undefined };
  events: { change?: (() => void) | undefined };
}) {
  const theme = useLook();
  const [text, setText] = useState<string | null>(null);
  return (
    <Field props={props}>
      <TextInput
        value={text ?? (parseDate(props.value) ? props.value : "")}
        placeholder={props.placeholder ?? "YYYY-MM-DD"}
        placeholderTextColor={toneOf(theme, "muted").color}
        editable={!props.disabled && !!bind.value}
        keyboardType="numbers-and-punctuation"
        maxLength={10}
        onChangeText={(next) => {
          setText(next);
          if ((next === "" || parseDate(next)) && next !== props.value) {
            bind.value?.(next);
            events.change?.();
          }
        }}
        onBlur={() => setText(null)}
        accessibilityLabel={props.label}
        accessibilityHint={props.error}
        style={{ ...typography(theme, "body"), ...fieldBox(theme, props.error) }}
        {...a11yProps(props)}
      />
    </Field>
  );
}

const KEYBOARDS = { text: "default", email: "email-address", number: "decimal-pad", phone: "phone-pad", url: "url", search: "web-search" } as const;

export function TextField({ props, bind = {}, events = {} }: PartProps<"TextField">) {
  const theme = useLook();
  return (
    <Field props={props}>
      <TextInput
        value={props.value ?? ""}
        placeholder={props.placeholder}
        placeholderTextColor={toneOf(theme, "muted").color}
        editable={!props.disabled && !!bind.value}
        secureTextEntry={!!props.secure}
        keyboardType={KEYBOARDS[(props.keyboard ?? "text") as keyof typeof KEYBOARDS]}
        multiline={!!props.multiline}
        returnKeyType={events.submit && !props.multiline ? "go" : undefined}
        onChangeText={(value) => {
          bind.value?.(value);
          events.change?.();
        }}
        onSubmitEditing={events.submit}
        accessibilityLabel={props.label}
        accessibilityHint={props.error}
        style={{
          ...typography(theme, "body"),
          ...fieldBox(theme, props.error),
          minHeight: props.multiline ? 88 : 44,
          textAlignVertical: props.multiline ? "top" : "center",
        }}
        {...a11yProps(props)}
      />
    </Field>
  );
}

export function Checkbox({ props, bind = {}, events = {} }: PartProps<"Checkbox">) {
  const theme = useLook();
  const on = !!props.checked;
  const dead = props.disabled || !bind.checked;
  const primary = toneOf(theme, "primary");
  return (
    <View>
      <Pressable
        disabled={dead}
        onPress={() => {
          bind.checked?.(!on);
          events.change?.();
        }}
        accessibilityRole="checkbox"
        accessibilityState={{ checked: on, disabled: !!dead }}
        accessibilityLabel={props.label}
        accessibilityHint={props.error}
        style={{ flexDirection: "row", alignItems: "center", gap: spacing(theme, "sm"), minHeight: 44, opacity: dead ? 0.5 : 1 }}
        {...a11yProps(props)}
      >
        <View
          style={{
            width: 22,
            height: 22,
            alignItems: "center",
            justifyContent: "center",
            borderRadius: radiusOf(theme, "sm"),
            borderWidth: 2,
            borderColor: on ? primary.color : surfaceOf(theme, "border"),
            backgroundColor: on ? primary.color : "transparent",
          }}
        >
          {/* biome-ignore lint/correctness/noReactNativeRawText: inside a Text (RNText). */}
          {on && <RNText style={{ color: primary.onColor, fontSize: 14, lineHeight: 16, fontWeight: "700" }}>{"✓"}</RNText>}
        </View>
        {props.label && <RNText style={typography(theme, "body")}>{props.label}</RNText>}
      </Pressable>
      <Validation text={props.error} theme={theme} />
    </View>
  );
}

export function Switch({ props, bind = {}, events = {} }: PartProps<"Switch">) {
  const theme = useLook();
  const on = !!props.checked;
  const dead = props.disabled || !bind.checked;
  const toggle = (value: boolean) => {
    bind.checked?.(value);
    events.change?.();
  };
  return (
    <View>
      {/* The label toggles too; the row itself isn't an accessibility element (the switch is). */}
      <Pressable
        disabled={dead}
        accessible={false}
        onPress={() => toggle(!on)}
        style={{ flexDirection: "row", alignItems: "center", gap: spacing(theme, "sm"), minHeight: 44 }}
      >
        <RNSwitch
          value={on}
          disabled={dead}
          onValueChange={toggle}
          trackColor={{ false: surfaceOf(theme, "border"), true: toneOf(theme, "primary").color }}
          accessibilityLabel={props.label}
          accessibilityHint={props.error}
          {...a11yProps(props)}
        />
        {props.label && <RNText style={typography(theme, "body")}>{props.label}</RNText>}
      </Pressable>
      <Validation text={props.error} theme={theme} />
    </View>
  );
}
