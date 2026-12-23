import { Image } from "expo-image";
import { thumbhashPlaceholder } from "../lib/thumbhash-placeholder";
import type { CarouselItem } from "./viewer-types";

export function ThumbPage({ item }: { item: CarouselItem }) {
  return (
    <Image
      source={{ uri: item.thumbUrl }}
      placeholder={thumbhashPlaceholder(item.thumbhash)}
      contentFit="contain"
      style={{ flex: 1, width: "100%", height: "100%" }}
      transition={150}
    />
  );
}
