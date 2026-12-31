## How the harbour works

A harbour is a place where **ships find shelter** from wind and waves, and where goods move between the sea and the land. Most of them grew at the mouth of a river, because the river brought both *deep water* and a way inland. The oldest known harbour lies on the coast of the Red Sea and is about 4,500 years old.

港口是船只停靠和装卸货物的地方。大多数港口建在河口,因为河流既带来了**深水**,也带来了通往内陆的道路。今天,世界上最繁忙的港口每天要处理超过十万个集装箱。

- The **pilot** comes on board first and guides the ship in 🚢
- Tugs push and pull, since a large ship steers badly at low speed 👩🏽‍✈️
- The crew makes the ship fast with `mooring lines`, and the [cranes](https://example.com/cranes) begin

```ts
export function berth(ships: readonly Ship[], quay: Quay): Plan {
  const free = quay.places.filter((place) => !place.taken);
  // The longest ship first, as it fits in the fewest places.
  return [...ships].sort((a, b) => b.length - a.length).map((ship) => ({ ship, place: free.shift() }));
}
```

| Harbour | Country | Containers in a year |
| --- | --- | ---: |
| Shanghai | China | 49 million |
| Singapore | Singapore | 39 million |
| Rotterdam | Netherlands | 13 million |

1. A ship waits outside until its place is free.
2. It then has a *window* of some hours. If it comes late, another ship may take the place 🇳🇱.
