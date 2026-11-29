# Credits

Each third-party file inside `core/` is listed here with its author, source and license. Everything else in `core/` is under the GNU Affero General Public License v3.0 only, in [LICENSE](LICENSE).

No SRD material ships in `core/` yet. `NOTICE.md`, with the notice the SRD's license asks for, arrives in the tag that first moves SRD material.

## Common-password list

`server/common-passwords.txt` holds the 10,000 most common passwords from [SecLists](https://github.com/danielmiessler/SecLists), by Daniel Miessler and the SecLists contributors (`Passwords/Common-Credentials/10k-most-common.txt` at commit `913b327317496d062bcc7cace524aaad8a693be2`), with a header of comment lines added and the entries unmodified. `server/passwords.ts` refuses a new password found on it. It is used under the MIT License:

```
MIT License

Copyright (c) 2018 Daniel Miessler

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
