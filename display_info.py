"""Windows display inspector & utility helper for SyncCast.

Queries exact physical resolution, DPI scaling, and hardware refresh rate (Hz)
for every active monitor using Windows Per-Monitor V2 DPI awareness APIs.
Also provides SVG QR code generation and optional self-signed TLS cert creation.
"""

import argparse
import ctypes
import ipaddress
import json
import os
import platform
import sys
from datetime import datetime, timedelta, timezone


def get_windows_displays():
    """Return active Windows displays with physical pixels, DPI scale, and refresh rate."""
    from ctypes import wintypes

    user32 = ctypes.windll.user32
    try:
        # DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = -4
        user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
    except Exception:
        try:
            ctypes.windll.shcore.SetProcessDpiAwareness(2)
        except Exception:
            pass

    class DEVMODEW(ctypes.Structure):
        _fields_ = [
            ("dmDeviceName", wintypes.WCHAR * 32),
            ("dmSpecVersion", wintypes.WORD),
            ("dmDriverVersion", wintypes.WORD),
            ("dmSize", wintypes.WORD),
            ("dmDriverExtra", wintypes.WORD),
            ("dmFields", wintypes.DWORD),
            ("dmPositionX", ctypes.c_long),
            ("dmPositionY", ctypes.c_long),
            ("dmDisplayOrientation", wintypes.DWORD),
            ("dmDisplayFixedOutput", wintypes.DWORD),
            ("dmColor", ctypes.c_short),
            ("dmDuplex", ctypes.c_short),
            ("dmYResolution", ctypes.c_short),
            ("dmTTOption", ctypes.c_short),
            ("dmCollate", ctypes.c_short),
            ("dmFormName", wintypes.WCHAR * 32),
            ("dmLogPixels", wintypes.WORD),
            ("dmBitsPerPel", wintypes.DWORD),
            ("dmPelsWidth", wintypes.DWORD),
            ("dmPelsHeight", wintypes.DWORD),
            ("dmDisplayFlags", wintypes.DWORD),
            ("dmDisplayFrequency", wintypes.DWORD),
            ("dmICMMethod", wintypes.DWORD),
            ("dmICMIntent", wintypes.DWORD),
            ("dmMediaType", wintypes.DWORD),
            ("dmDitherType", wintypes.DWORD),
            ("dmReserved1", wintypes.DWORD),
            ("dmReserved2", wintypes.DWORD),
            ("dmPanningWidth", wintypes.DWORD),
            ("dmPanningHeight", wintypes.DWORD),
        ]

    class DISPLAY_DEVICEW(ctypes.Structure):
        _fields_ = [
            ("cb", wintypes.DWORD),
            ("DeviceName", wintypes.WCHAR * 32),
            ("DeviceString", wintypes.WCHAR * 128),
            ("StateFlags", wintypes.DWORD),
            ("DeviceID", wintypes.WCHAR * 128),
            ("DeviceKey", wintypes.WCHAR * 128),
        ]

    class POINT(ctypes.Structure):
        _fields_ = [("x", ctypes.c_long), ("y", ctypes.c_long)]

    def get_dpi_for_point(x, y):
        try:
            pt = POINT(x + 1, y + 1)
            hmonitor = user32.MonitorFromPoint(pt, 2)  # MONITOR_DEFAULTTONEAREST
            dpi_x = ctypes.c_uint(96)
            dpi_y = ctypes.c_uint(96)
            res = ctypes.windll.shcore.GetDpiForMonitor(
                hmonitor, 0, ctypes.byref(dpi_x), ctypes.byref(dpi_y)
            )
            if res == 0 and dpi_x.value > 0:
                return dpi_x.value
        except Exception:
            pass
        return 96

    displays = []
    idx = 0
    while True:
        dd = DISPLAY_DEVICEW()
        dd.cb = ctypes.sizeof(dd)
        if not user32.EnumDisplayDevicesW(None, idx, ctypes.byref(dd), 0):
            break
        idx += 1

        # DISPLAY_DEVICE_ACTIVE = 0x1
        if not (dd.StateFlags & 0x1):
            continue

        dm = DEVMODEW()
        dm.dmSize = ctypes.sizeof(dm)
        # ENUM_CURRENT_SETTINGS = -1
        if not user32.EnumDisplaySettingsW(dd.DeviceName, -1, ctypes.byref(dm)):
            continue

        dpi = get_dpi_for_point(dm.dmPositionX, dm.dmPositionY)
        scale = round(dpi / 96.0, 2)
        phys_w = int(dm.dmPelsWidth)
        phys_h = int(dm.dmPelsHeight)
        logical_w = round(phys_w / scale) if scale else phys_w
        logical_h = round(phys_h / scale) if scale else phys_h
        is_primary = bool(dd.StateFlags & 0x4)
        freq = int(dm.dmDisplayFrequency) or 60

        displays.append(
            {
                "index": len(displays) + 1,
                "device": dd.DeviceName,
                "label": f"显示器 {len(displays) + 1}" + (" (主显示器)" if is_primary else ""),
                "gpu": dd.DeviceString,
                "primary": is_primary,
                "physicalWidth": phys_w,
                "physicalHeight": phys_h,
                "logicalWidth": logical_w,
                "logicalHeight": logical_h,
                "dpi": int(dpi),
                "scalePercent": int(round(scale * 100)),
                "refreshRate": freq,
                "bitsPerPel": int(dm.dmBitsPerPel),
                "x": int(dm.dmPositionX),
                "y": int(dm.dmPositionY),
            }
        )

    displays.sort(key=lambda d: (not d["primary"], d["index"]))
    return displays


def generate_qr_svg(text):
    """Generate an SVG QR code string for the given invite URL."""
    try:
        import qrcode
        import qrcode.image.svg
    except ImportError:
        sys.stderr.write("缺少 Python 依赖模块 'qrcode'，请运行: pip install -r requirements.txt\n")
        sys.exit(2)

    qr = qrcode.QRCode(
        version=None,
        error_correction=qrcode.constants.ERROR_CORRECT_M,
        box_size=8,
        border=2,
    )
    qr.add_data(text)
    qr.make(fit=True)
    img = qr.make_image(image_factory=qrcode.image.svg.SvgPathImage)
    return img.to_string().decode("utf-8")


def generate_self_signed_cert(cert_dir, lan_ips):
    """Generate a self-signed TLS certificate for HTTPS mode using cryptography."""
    try:
        from cryptography import x509
        from cryptography.hazmat.primitives import hashes, serialization
        from cryptography.hazmat.primitives.asymmetric import rsa
        from cryptography.x509.oid import NameOID
    except ImportError:
        sys.stderr.write("缺少 Python 依赖模块 'cryptography'，请运行: pip install -r requirements.txt\n")
        sys.exit(2)

    os.makedirs(cert_dir, exist_ok=True)
    cert_path = os.path.join(cert_dir, "cert.pem")
    key_path = os.path.join(cert_dir, "key.pem")
    tmp_cert_path = cert_path + ".tmp"
    tmp_key_path = key_path + ".tmp"

    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    subject = issuer = x509.Name(
        [x509.NameAttribute(NameOID.COMMON_NAME, "SyncCast Local")]
    )

    san_entries = [
        x509.DNSName("localhost"),
        x509.IPAddress(ipaddress.ip_address("127.0.0.1")),
        x509.IPAddress(ipaddress.ip_address("::1")),
    ]
    for ip_str in lan_ips:
        try:
            san_entries.append(x509.IPAddress(ipaddress.ip_address(ip_str)))
        except ValueError:
            pass

    now = datetime.now(timezone.utc)
    cert = (
        x509.CertificateBuilder()
        .subject_name(subject)
        .issuer_name(issuer)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - timedelta(minutes=5))
        .not_valid_after(now + timedelta(days=365))
        .add_extension(x509.SubjectAlternativeName(san_entries), critical=False)
        .sign(key, hashes.SHA256())
    )

    try:
        with open(tmp_key_path, "wb") as f:
            f.write(
                key.private_bytes(
                    encoding=serialization.Encoding.PEM,
                    format=serialization.PrivateFormat.TraditionalOpenSSL,
                    encryption_algorithm=serialization.NoEncryption(),
                )
            )
        with open(tmp_cert_path, "wb") as f:
            f.write(cert.public_bytes(serialization.Encoding.PEM))
        os.replace(tmp_key_path, key_path)
        os.replace(tmp_cert_path, cert_path)
    except Exception:
        for p in (tmp_key_path, tmp_cert_path):
            if os.path.exists(p):
                try:
                    os.remove(p)
                except OSError:
                    pass
        raise

    return {"certPath": cert_path, "keyPath": key_path}


def main():
    if hasattr(sys.stdout, "reconfigure"):
        try:
            sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass
    parser = argparse.ArgumentParser(description="SyncCast system helper")
    parser.add_argument(
        "--mode",
        choices=["displays", "qr", "cert"],
        default="displays",
        help="Operation mode",
    )
    parser.add_argument("--text", default="", help="Text for QR code generation")
    parser.add_argument("--cert-dir", default=".certs", help="Certificate output directory")
    parser.add_argument("--ips", default="", help="Comma-separated LAN IPs for SAN")
    args = parser.parse_args()

    if args.mode == "displays":
        if platform.system() != "Windows":
            print(json.dumps({"supported": False, "displays": []}))
            return
        displays = get_windows_displays()
        print(json.dumps({"supported": True, "displays": displays}, ensure_ascii=False))
    elif args.mode == "qr":
        if not args.text:
            print("", end="")
            sys.exit(1)
        print(generate_qr_svg(args.text), end="")
    elif args.mode == "cert":
        ips = [ip.strip() for ip in args.ips.split(",") if ip.strip()]
        result = generate_self_signed_cert(args.cert_dir, ips)
        print(json.dumps(result))


if __name__ == "__main__":
    main()
