import { expect, it } from "vitest";
import { setViewerOrigin, takeViewerOrigin } from "./viewer-origin";

const origin = {
  key: "a",
  rect: { x: 0, y: 0, width: 10, height: 10 },
  source: { uri: "file:///a.jpg" },
};

it("entrega el origen una sola vez y solo a la foto que se abrió", () => {
  setViewerOrigin(origin);
  expect(takeViewerOrigin("a")).toEqual(origin);
  expect(takeViewerOrigin("a")).toBeNull();

  setViewerOrigin(origin);
  expect(takeViewerOrigin("otra")).toBeNull();
  expect(takeViewerOrigin("a")).toBeNull();
});
