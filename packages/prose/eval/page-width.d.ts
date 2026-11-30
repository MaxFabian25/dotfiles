// The part of the charts skill's page_width.mjs that harness.ts re-exports. The
// script ships as plain JavaScript, so this declaration lets the root project
// typecheck without allowJs and without a declaration file in the plugin payload.
declare module "*/charts/scripts/page_width.mjs" {
  export const WIDTHS: ReadonlyArray<number>;
  export const SMALL: number;
  export const FONTS: string;

  /** A page that could not be loaded or measured. */
  export class PageError extends Error {}

  /** One agent-browser session. */
  export class Browser {
    constructor(name: string);
    call(...args: ReadonlyArray<string>): string;
    atWidth(width: number, waitMs?: number): void;
    json(script: string): unknown;
    close(): void;
  }

  export interface Width {
    readonly width: number;
    readonly scroll: number;
    readonly viewport: number;
    readonly fits: boolean;
  }

  export interface TextSizes {
    readonly n: number;
    readonly min: number | null;
    readonly small: ReadonlyArray<readonly [number, string]>;
  }

  export function atEachWidth(
    browser: Browser,
    url: string,
  ): Generator<Width, void, unknown>;
  export const textSizes: (browser: Browser, url: string) => TextSizes;
}
