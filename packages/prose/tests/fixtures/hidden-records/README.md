# Files with real hidden records

Real programs wrote these files. Each one is an unchanged copy of a public test file, and the names in
it belong to that project.

| File | Source | Licence |
| --- | --- | --- |
| `basic.pdf`, `basic-password.pdf` | [c2pa-rs](https://github.com/contentauth/c2pa-rs/tree/main/sdk/tests/fixtures), same names | MIT or Apache-2.0 |
| `camera.jpg` | c2pa-rs, `IMG_0003.jpg` | MIT or Apache-2.0 |
| `credentials.jpg` | c2pa-rs, `polyglot_signed.jpg` | MIT or Apache-2.0 |
| `remote-manifest.png` | c2pa-rs, `libpng-test_with_url.png` | MIT or Apache-2.0 |
| `xmp.webp` | c2pa-rs, `test_xmp.webp` | MIT or Apache-2.0 |
| `word.docx` | [Open-XML-SDK](https://github.com/dotnet/Open-XML-SDK/tree/main/test/DocumentFormat.OpenXml.Tests.Assets/assets), `Simple.docx` | MIT |
| `slides.pptx` | Open-XML-SDK, `wrapEAvert_bodyPrVert_VerticalTextEAvert.pptx` | MIT |
| `workbook.xlsx` | Open-XML-SDK, `Revision_NameCommentChange.xlsx` | MIT |

`places.json` lists every attribute, element, part, and key that can hold free text. `words.ts` makes it
from the [Open XML SDK](https://github.com/dotnet/Open-XML-SDK) (MIT) and the
[Arlington PDF Model](https://github.com/pdf-association/arlington-pdf-model) (Apache-2.0), as
[CONTRIBUTING.md](../../../CONTRIBUTING.md#change-the-hidden-records-script) says.

Add only public files whose licence allows a copy here. The tests build every other case themselves.
