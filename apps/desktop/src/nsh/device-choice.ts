import { signal, Storage } from "nsh";

interface DeviceChoice<Value extends string> {
  value: () => Value;
  /** Anything that is not one of the values is the first. */
  set: (value: string) => void;
  /** Call it before the first page shows. */
  restore: () => Promise<void>;
}

/** A setting of this device, not of the account. The first value holds until the user picks another. `apply` puts it into effect. */
export function deviceChoice<Value extends string>(key: string, values: readonly [Value, ...Value[]], apply = (_value: Value) => {}, aliases?: Readonly<Record<string, Value>>): DeviceChoice<Value> {
  const chosen = signal(values[0]);
  const show = (choice: string | null) => {
    const value = values.find((known) => known === choice) ?? values[0];
    chosen.set(value);
    apply(value);
    return value;
  };
  return {
    value: () => chosen(),
    set(choice) {
      const value = show(choice);
      void (value === values[0] ? Storage.removeItem(key) : Storage.setItem(key, value)).catch(() => {});
    },
    async restore() {
      const saved = await Storage.getItem(key).catch(() => null);
      show(saved ? aliases?.[saved] ?? saved : saved);
    },
  };
}
