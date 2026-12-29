#!/usr/bin/env python3
"""Generate the 3D models of the parts that have no freely licensed one.

Dimensions in mm. Plan dimensions come from public drawings; part heights that
those drawings do not give are estimates.
  - Raspberry Pi Zero 2 W: official mechanical drawing (datasheets.raspberrypi.com)
  - IT8951 driver HAT (B): Waveshare dimension picture and product photos
  - 7.8" panel: ED078KC2 outline drawing (Waveshare specification)
  - JST PH and Phoenix PTSM connectors: footprint outlines
  - standoffs, frame: parts list and drawings of the previous board
    (github.com/seb-ma/eInkFrame)

Each model is drawn in the frame of its footprint (same origin, Y up, Z = 0 on
the front face of the board), so it needs no offset or rotation in KiCad.

Requires CadQuery (https://github.com/CadQuery/cadquery):
    python3 make_models.py
"""

from pathlib import Path

import cadquery as cq

OUT = Path(__file__).parent / "3dmodels"

PCB_GREEN = cq.Color(0.05, 0.35, 0.15)
PCB_BLUE = cq.Color(0.05, 0.2, 0.55)
BLACK = cq.Color(0.08, 0.08, 0.09)
METAL = cq.Color(0.78, 0.78, 0.76)
GOLD = cq.Color(0.85, 0.68, 0.25)
CREAM = cq.Color(0.92, 0.9, 0.82)
YELLOW = cq.Color(0.95, 0.8, 0.1)
NYLON = cq.Color(0.9, 0.9, 0.88)
GLASS = cq.Color(0.82, 0.84, 0.82)
INK = cq.Color(0.95, 0.95, 0.93)
WOOD = cq.Color(0.25, 0.16, 0.1, 0.55)

# Standoff lengths, i.e. height of each board above the front face of the main one.
PI_STACK = 10.0  # RAF M2105-2545: 2.5 (pin header insulator) + 7.5 (socket)
HAT_STACK = 18.0  # RAF M2113-2545
FRAME_STACK = 23.0  # M3, between the main board and the back of the frame


def box(x0, x1, y0, y1, z0, z1):
    x0, x1 = sorted((x0, x1))
    y0, y1 = sorted((y0, y1))
    z0, z1 = sorted((z0, z1))
    return cq.Workplane("XY").box(x1 - x0, y1 - y0, z1 - z0, centered=False).translate((x0, y0, z0))


def cylinder(x, y, z0, z1, diameter):
    return cq.Workplane("XY").center(x, y).circle(diameter / 2).extrude(z1 - z0).translate((0, 0, z0))


def standoff(x, y, height):
    hexagon = cq.Workplane("XY").center(x, y).polygon(6, 5.2).extrude(height)
    return hexagon.cut(cylinder(x, y, 0, height, 2.6))


def save(name, parts):
    assembly = cq.Assembly(name=name)
    for index, (shape, color) in enumerate(parts):
        assembly.add(shape, name=f"{name}_{index}", color=color)
    assembly.export(str(OUT / f"{name}.step"))


def raspberry_pi_zero():
    """Mounted upside down (components facing the main board).

    Origin: centre of the 40-pin socket. Drawing coordinates (u along the 65 mm
    side, v across the 30 mm side, header at the top) map to X = v - 26.5,
    Y = u - 32.5.
    """

    def part(u0, u1, v0, v1, h0, h1):
        """Box standing on the component face, h measured away from it."""
        return box(v0 - 26.5, v1 - 26.5, u0 - 32.5, u1 - 32.5, PI_STACK - h0, PI_STACK - h1)

    board = box(-26.5, 3.5, -32.5, 32.5, PI_STACK, PI_STACK + 1.4).edges("|Z").fillet(3)
    holes = [(v - 26.5, u - 32.5) for u in (3.5, 61.5) for v in (3.5, 26.5)]
    for x, y in holes:
        board = board.cut(cylinder(x, y, PI_STACK - 1, PI_STACK + 3, 2.75))
    parts = [(board, PCB_GREEN)]
    parts.append((part(8.37 - 1.27, 56.63 + 1.27, 23.96, 29.04, 0, 2.5), BLACK))  # pin header
    for column in range(20):
        for v in (25.23, 27.77):
            u = 8.37 + 2.54 * column
            parts.append((part(u - 0.32, u + 0.32, v - 0.32, v + 0.32, -3.0, 8.5), GOLD))
    parts += [
        (part(6.9, 17.8, -0.5, 7.0, 0, 3.3), METAL),  # mini HDMI
        (part(37.6, 45.2, -1.2, 4.7, 0, 2.8), METAL),  # micro USB (data)
        (part(50.1, 57.8, -1.2, 4.7, 0, 2.8), METAL),  # micro USB (power)
        (part(1.6, 13.1, 10.9, 23.0, 0, 1.5), METAL),  # SD card slot
        (part(19.8, 34.8, 6.6, 21.6, 0, 1.2), BLACK),  # SiP
        (part(37.5, 49.7, 7.5, 19.8, 0, 1.5), METAL),  # radio shield
        (part(61.5, 65.0, 7.0, 23.1, 0, 1.3), CREAM),  # camera connector
    ]
    parts += [(standoff(x, y, PI_STACK), NYLON) for x, y in holes]
    save("rpi_zero_2w", parts)


def it8951_hat():
    """Origin: header-side, top corner of the HAT as mounted (board 142.57, 60.11).

    Picture coordinates (u along the 65.15 mm side, v across, header at the
    bottom) map to X = v, Y = -u (the HAT is turned a quarter turn clockwise).
    """

    def part(u0, u1, v0, v1, z0, z1):
        return box(v0, v1, -u1, -u0, z0, z1)

    top = HAT_STACK + 1.6
    board = part(0, 65.15, 0, 56.21, HAT_STACK, top).edges("|Z").fillet(3)
    holes = [(v, -u) for u in (3.63, 61.64) for v in (3.52, 52.72)]
    for x, y in holes:
        board = board.cut(cylinder(x, y, HAT_STACK - 1, top + 1, 3.0))
    parts = [(board, PCB_BLUE)]

    def above(u0, u1, v0, v1, height, color):
        parts.append((part(u0, u1, v0, v1, top, top + height), color))

    above(34.1, 47.8, 15.9, 29.4, 1.6, BLACK)  # IT8951
    above(7.0, 13.3, 15.3, 21.5, 0.9, BLACK)  # panel PMIC
    above(14.5, 21.4, 37.2, 44.0, 3.0, METAL)  # inductors
    above(12.2, 17.1, 24.0, 28.6, 2.0, METAL)
    above(58.0, 64.3, 10.7, 34.2, 2.0, CREAM)  # 40-pin panel connector
    above(20.8, 42.4, 50.4, 55.2, 2.0, CREAM)  # I80 connector
    above(7.0, 15.0, 50.8, 57.0, 2.8, METAL)  # USB
    above(50.0, 56.6, 52.6, 55.6, 1.6, METAL)  # SPI / I80 switch
    above(62.0, 65.6, 40.0, 46.0, 2.0, METAL)  # reset key
    above(0.2, 2.7, 11.9, 45.1, 2.5, YELLOW)  # right-angle pin header
    above(7.2, 57.9, 1.0, 6.0, 0.4, GOLD)  # 40 solder points
    # Underside: 40-pin female socket (unused here) and the PH 8-pin connector.
    parts.append((part(7.2, 58.0, 1.0, 6.1, HAT_STACK - 8.5, HAT_STACK), BLACK))
    parts.append((part(23.0, 41.0, 48.6, 56.2, HAT_STACK - 5.5, HAT_STACK), CREAM))
    parts += [(standoff(x, y, HAT_STACK), NYLON) for x, y in holes]
    save("it8951_hat_b", parts)


def display():
    """Panel, picture frame and its four standoffs. Origin: centre of the panel.

    The components face the frame, the bare side of the board faces the back.
    Frame: 173.8 x 127.6 inside, 163.8 x 117.6 visible, border at least 10 wide
    and 12 deep. Thickness of the lip and of the backing board are estimates.
    """
    back = FRAME_STACK
    front = back + 12.0
    outer = box(-96.9, 96.9, -73.8, 73.8, back, front)
    recess = box(-86.9, 86.9, -63.8, 63.8, back, front - 2.0)
    opening = box(-81.9, 81.9, -58.8, 58.8, back, front)
    glass_z = front - 2.0 - 0.78
    glass = box(-86.9, 86.9, -63.8, 63.8, glass_z, glass_z + 0.78)
    active = box(-81.6, 76.6, -59.3, 59.3, glass_z + 0.78, glass_z + 0.83)
    backing = box(-86.9, 86.9, -63.8, 63.8, glass_z - 3.0, glass_z)
    parts = [(outer.cut(recess).cut(opening), WOOD), (backing, WOOD), (glass, GLASS), (active, INK)]
    # M3 standoffs at the corner holes of the board (185 x 100.8 apart).
    parts += [(standoff(x, y, FRAME_STACK), METAL) for x in (-92.5, 92.5) for y in (-50.42, 50.38)]
    save("epd_frame", parts)


def jst_ph_side_entry():
    """S8B-PH-SM4-TB with the cable plug mated. Mouth towards footprint +Y (model -Y)."""
    housing = box(-9.95, 9.95, -4.4, 1.6, 0, 5.5).cut(box(-8.9, 8.9, -4.4, 0.0, 0.8, 5.0))
    plug = box(-8.9, 8.9, -7.4, 0.0, 0.8, 5.0)
    pins = [(box(x - 0.25, x + 0.25, 1.6, 4.6, 0, 0.4), METAL) for x in range(-7, 8, 2)]
    save("jst_ph_8_side", [(housing, CREAM), (plug, NYLON), *pins])


def ptsm_terminal():
    """Phoenix PTSM 0,5/3 horizontal SMD. Wire entry towards footprint +Y (model -Y)."""
    body = box(-5.05, 5.05, -10.3, -1.3, 0, 5.0)
    for x in (-2.5, 0.0, 2.5):
        body = body.cut(box(x - 0.8, x + 0.8, -10.3, -7.0, 1.6, 3.4))
    pins = [(box(x - 0.4, x + 0.4, -1.3, 1.3, 0, 0.5), METAL) for x in (-2.5, 0.0, 2.5)]
    save("ptsm_3_smd", [(body, CREAM), *pins])


if __name__ == "__main__":
    OUT.mkdir(exist_ok=True)
    raspberry_pi_zero()
    it8951_hat()
    display()
    jst_ph_side_entry()
    ptsm_terminal()
