import { font } from "./theme.ts";

/**
 * Atkinson Hyperlegible Next, the easy-read font an account can draw the
 * app in (docs/design/m6-players.md, section 5.12). It was made for the
 * Braille Institute to keep letters and digits apart that other fonts draw
 * alike, such as I, l and 1, or O and 0.
 *
 * scripts/easyReadFont.ts makes both files from the font's own repository,
 * with the characters Inter's files keep (interFont.ts), so the two fall
 * back for the same ones. easyReadFont.test.ts holds globals.css's rules
 * and CREDITS.md to these names.
 */

/** The family name the @font-face rules give it. */
export const EASY_READ_FAMILY = "Atkinson Hyperlegible Next";

/** The commit of github.com/googlefonts/atkinson-hyperlegible-next the files come from. */
export const EASY_READ_COMMIT = "7925f50f649b3813257faf2f4c0b381011f434f1";

/** The weights its files hold, narrower than Inter's 100 to 900. The theme asks for 400 to 700. */
export const EASY_READ_WEIGHTS = "200 800";

/**
 * Where the app serves each file, named for its hash as Inter's are, so
 * browsers may keep it for good (server/http/static.ts). No page preloads
 * them: a browser fetches a file once some text is drawn in it.
 */
export const EASY_READ_FILES = {
  roman: "/fonts/AtkinsonHyperlegibleNext-3125d4b8.woff2",
  italic: "/fonts/AtkinsonHyperlegibleNext-Italic-9e0f75f1.woff2",
} as const;

/** The font stack it leads. Inter stands behind it, since its files lack the arrows and some rarer letters, such as ō. */
export const EASY_READ_STACK = `"${EASY_READ_FAMILY}", ${font.body}`;

/** Its license, beside the files. */
export const EASY_READ_LICENSE = "/fonts/AtkinsonHyperlegibleNext-LICENSE.txt";
