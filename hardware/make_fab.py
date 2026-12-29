#!/usr/bin/env python3
"""Regenerate the fabrication files in fab/ from the KiCad board.

Needs KiCad (kicad-cli and the pcbnew Python module). Run from anywhere:
    python3 hardware/make_fab.py
"""
import csv
import re
import shutil
import subprocess
import zipfile
from pathlib import Path

import pcbnew

ROOT = Path(__file__).resolve().parent
BOARD = ROOT / "eink-frame-ha.kicad_pcb"
FAB = ROOT / "fab"
GERBERS = FAB / "gerbers"

# value: (manufacturer, MPN, LCSC number or "" when none was found)
PARTS = {
    "10u": ("Samsung", "CL21A106KAYNNNE", "C15850"),
    "100n": ("Yageo", "CC0805KRX7R9BB104", "C49678"),
    "4k7 x4": ("UNI-ROYAL", "4D03WGJ0472T5E", "C1980"),
    "47k": ("UNI-ROYAL", "0805W8F4702T5E", "C17713"),
    "AT42QT2120": ("Microchip", "AT42QT2120-SU", "C1522282"),
    "BME688": ("Bosch Sensortec", "BME688", "C3664478"),
    "IT8951 SPI": ("JST", "S8B-PH-SM4-TB(LF)(SN)", "C265121"),
    "Raspberry Pi": ("Samtec", "SSM-120-F-DV", ""),
    "Touches": ("Phoenix Contact", "1814647", ""),
}


def part_key(value):
    return "Touches" if value.startswith("Touches") else value


def body_centre(footprint):
    """Centre of the component body: the Phoenix origin is not on it."""
    if not footprint.GetValue().startswith("Touches"):
        return footprint.GetPosition()
    boxes = [g.GetBoundingBox() for g in footprint.GraphicalItems()
             if g.GetLayer() == pcbnew.F_Fab and g.GetClass() == "PCB_SHAPE"]
    return pcbnew.VECTOR2I(
        (min(b.GetLeft() for b in boxes) + max(b.GetRight() for b in boxes)) // 2,
        (min(b.GetTop() for b in boxes) + max(b.GetBottom() for b in boxes)) // 2)


def natural(reference):
    prefix, number = re.match(r"(\D+)(\d+)", reference).groups()
    return (prefix, int(number))


def cli(*args):
    subprocess.run(["kicad-cli", "pcb", *args, str(BOARD)], check=True,
                   stdout=subprocess.DEVNULL)


def main():
    shutil.rmtree(FAB, ignore_errors=True)
    GERBERS.mkdir(parents=True)
    cli("export", "gerbers", "-o", f"{GERBERS}/", "--no-protel-ext", "-l",
        "F.Cu,B.Cu,F.Paste,F.Mask,B.Mask,F.SilkS,B.SilkS,Edge.Cuts")
    cli("export", "drill", "-o", f"{GERBERS}/", "--format", "excellon",
        "--excellon-units", "mm", "--excellon-separate-th")
    with zipfile.ZipFile(FAB / "eink-frame-ha-gerbers.zip", "w",
                         zipfile.ZIP_DEFLATED) as archive:
        for path in sorted(GERBERS.iterdir()):
            archive.write(path, path.name)

    board = pcbnew.LoadBoard(str(BOARD))
    parts = sorted(
        (f for f in board.GetFootprints()
         if not f.GetAttributes() & pcbnew.FP_EXCLUDE_FROM_BOM),
        key=lambda f: natural(f.GetReference()))

    groups = {}
    for f in parts:
        groups.setdefault(part_key(f.GetValue()), []).append(f)
    with open(FAB / "bom.csv", "w", newline="") as out:
        writer = csv.writer(out)
        writer.writerow(["Comment", "Designator", "Footprint", "LCSC Part #",
                         "Manufacturer", "MPN", "Quantity"])
        for key, group in groups.items():
            maker, mpn, lcsc = PARTS[key]
            writer.writerow([
                key, ",".join(f.GetReference() for f in group),
                str(group[0].GetFPID().GetLibItemName()), lcsc, maker, mpn,
                len(group)])

    # Same coordinate system as the Gerber files: absolute, Y upwards.
    with open(FAB / "positions.csv", "w", newline="") as out:
        writer = csv.writer(out)
        writer.writerow(["Designator", "Mid X", "Mid Y", "Layer", "Rotation"])
        for f in parts:
            centre = body_centre(f)
            writer.writerow([
                f.GetReference(), f"{pcbnew.ToMM(centre.x):.3f}mm",
                f"{-pcbnew.ToMM(centre.y):.3f}mm", "Top",
                f"{f.GetOrientationDegrees() % 360:g}"])
    print(f"{len(parts)} parts, {len(groups)} BOM lines, files in {FAB}")


if __name__ == "__main__":
    main()
