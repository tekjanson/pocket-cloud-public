#!/usr/bin/env python3
"""Package a linked EFR32MG21 ELF into a Gecko Bootloader (.gbl) image and validate it."""

import json
import pathlib
import sys
from pygbl import GBL3Image, GBL3Prog, GBL3EraseProg, build_application_gbl3


def main() -> int:
    if len(sys.argv) != 3:
        print(f"Usage: {sys.argv[0]} <input.elf> <output.gbl>", file=sys.stderr)
        return 2

    elf_path = pathlib.Path(sys.argv[1])
    gbl_path = pathlib.Path(sys.argv[2])

    metadata = json.dumps({
        "metadata_version": 2,
        "fw_type": "pocketcloud-rf-mapper",
        "fw_variant": "zbdongle-e",
        "version": "1.0.0",
        "baudrate": 115200,
    }, sort_keys=True).encode("utf-8")

    with elf_path.open("rb") as f:
        image = build_application_gbl3(f, metadata=metadata)

    gbl_bytes = image.serialize(block_size=4)
    gbl_path.write_bytes(gbl_bytes)

    # Round-trip validation of serialized GBL3 tags and address bounds
    parsed = GBL3Image.from_bytes(gbl_bytes)
    prog_ranges = [
        (t.address, t.address + len(t.data))
        for t in parsed.tags
        if isinstance(t, (GBL3Prog, GBL3EraseProg))
    ]
    if not prog_ranges:
        raise RuntimeError("Generated GBL has no flash program tags")

    min_addr = min(a for a, _ in prog_ranges)
    max_addr = max(b for _, b in prog_ranges)
    if min_addr < 0x4000:
        raise RuntimeError(f"Unsafe GBL start address {min_addr:#x} (< bootloader end 0x4000)")

    print(
        f"[make_gbl] Built & verified {gbl_path.name}: {len(gbl_bytes)} bytes, "
        f"flash={min_addr:#010x}..{max_addr:#010x}, tags={len(parsed.tags)}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
