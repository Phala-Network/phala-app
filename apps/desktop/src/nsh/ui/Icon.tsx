import { Image, token, View, type JSX } from "nsh";
import { icons, type IconSource } from "./icons";
import { ICON } from "./platform";

/**
 * A Lucide icon of `icons`, tinted the text color (`muted` for secondary
 * text, or `color`) in the appearance shown. Screen readers skip it: the
 * control around it names it.
 */
export function Icon(props: { source: IconSource; size?: number; muted?: boolean; color?: string }): JSX.Element {
  const color = () => props.color ?? token(props.muted ? "muted-foreground" : "foreground");
  const size = () => props.size ?? ICON;
  return (
    // A browser draws an image a moment after it comes to the page. Stop takes the place of Send just then, and is only a square.
    <If when={props.source === icons.stop} else={<Image src={props.source} accessibilityElementsHidden style={{ width: size(), height: size(), tintColor: color() }} />}>
      <View accessibilityElementsHidden style={{ width: size(), height: size(), padding: size() / 8 }}>
        <View class="flex-1" style={{ backgroundColor: color(), borderRadius: size() / 12 }} />
      </View>
    </If>
  );
}
