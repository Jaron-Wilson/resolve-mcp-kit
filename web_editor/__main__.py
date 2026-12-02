"""python -m web_editor [serve | test-media | add <file> [name] | excerpt <file> <start s> <seconds> <name> |
                        colorcheck [--base URL] [--resolve] [--chrome PATH]]"""

import sys

from . import config, media


def main(argv):
    cmd = argv[0] if argv else "serve"
    if cmd == "serve":
        from .server import serve
        port = int(argv[1]) if len(argv) > 1 else None
        serve(port=port)
    elif cmd == "test-media":
        for it in media.make_test_media():
            print(it["id"], it["name"], it["state"])
    elif cmd == "add" and len(argv) >= 2:
        it = media.register(argv[1], argv[2] if len(argv) > 2 else None)
        print(it["id"], it["name"], it["state"], it.get("error", ""))
    elif cmd == "excerpt" and len(argv) == 5:
        it = media.excerpt(argv[1], float(argv[2]), float(argv[3]), argv[4])
        print(it["id"], it["name"], it["state"], it.get("error", ""))
    elif cmd == "colorcheck":
        from .colorcheck import main as cc
        return cc(argv[1:])
    else:
        print(__doc__)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
