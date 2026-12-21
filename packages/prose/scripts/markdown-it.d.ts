// The part of markdown-it's API that validate-release.ts uses (markdown-it does
// not bundle TypeScript declarations).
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
