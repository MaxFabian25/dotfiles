// The part of markdown-it's API that validate-release.ts uses. The package is
// installed by `npm ci` in packages/prose, which the root `bun run verify` does
// not run, so this declaration lets the root typecheck pass without it.
declare module "markdown-it" {
  export interface Token {
    readonly type: string;
    readonly content: string;
    readonly map: [number, number] | null;
    readonly children: ReadonlyArray<Token> | null;
    attrGet(name: string): string | null;
  }

  export default class MarkdownIt {
    constructor(presetName: "commonmark");
    parse(source: string, env: object): Array<Token>;
  }
}
