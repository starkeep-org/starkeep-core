---
"@starkeep/sync-engine": patch
---

A file that the cloud lacks no longer makes every sync request read up to 1,000 rows again. The cloud's bytes watermark rests below the first missing file of each author, and each exchange read a whole page of rows above it before it looked at the file. The exchange now looks at the first file alone, and reads on only when the file is there. The watermark moves as before, except that one exchange reads on for at most 64 pages, so a library with more authors than that can take more exchanges. The authors whose files wait longest get these pages first.
