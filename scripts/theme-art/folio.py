"""Rebuild the bundled display subset with fonttools 4.69.1 and brotli 1.2.0."""

from hashlib import sha256
from pathlib import Path

from fontTools import subset
from fontTools.ttLib import TTFont

assets = Path(__file__).resolve().parents[2] / "third_party" / "theme-assets"
source = assets / "GowunBatang-Regular.woff2"
target = assets / "UimoriFolio-Regular.woff2"
labels = "Uimori 0123456789,장면첫메시지"
names = {
    1: "Uimori Folio",
    3: "2.000;Uimori;UimoriFolio-Regular",
    4: "Uimori Folio Regular",
    6: "UimoriFolio-Regular",
}

options = subset.Options()
options.name_IDs = [0, 1, 2, 3, 4, 5, 6, 13, 14]  # Include copyright and OFL records.
options.recalc_timestamp = False
subsetter = subset.Subsetter(options=options)
subsetter.populate(text=labels)
with TTFont(source, recalcTimestamp=False) as font:
    subsetter.subset(font)
    for record in font["name"].names:
        if record.nameID in names:
            record.string = names[record.nameID].encode(record.getEncoding())
    assert set(font.getBestCmap()) == set(map(ord, labels))
    font.save(target)

print(target.name, sha256(target.read_bytes()).hexdigest())
print("unicode-range:", ", ".join(f"U+{ord(c):04X}" for c in sorted(set(labels))))
