import type { ReactNode } from "react";
import type { Point } from "./biAggregate";
import type { ChartAppearance } from "./biKinds";

export type ChartKit = ChartAppearance & {
  points: readonly Point[];
  theme: { ink: string; muted: string; line: string; axis: string; background: string };
  accent: string; dark: boolean; labels: boolean;
  axisNames?: { x: string; y: string };
  worldPath?: string;
  tone: (i: number) => string;
  frame: (children: ReactNode, warning?: boolean) => ReactNode;
  message: (reason: string) => ReactNode;
  mark: (point: Point, children: ReactNode, detail?: string) => ReactNode;
  opacity: (point: Point) => number;
  active: (point: Point) => boolean;
  clean: (text: string) => string;
  fit: (text: string, width: number, size?: number) => string;
  numberText: (value: string, width: number, size: number, approximate?: boolean) => string;
};
