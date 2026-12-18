"""エントリポイント。"""

from __future__ import annotations

import argparse
import asyncio
import logging
import sys
from pathlib import Path

from .config import load_or_create
from .signaling import SignalingClient


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="p2p-proxy-agent")
    parser.add_argument(
        "--config",
        default="agent.config.json",
        help="設定ファイルのパス（無ければ対話入力で作成）",
    )
    parser.add_argument("-v", "--verbose", action="store_true")
    args = parser.parse_args(argv)

    logging.basicConfig(
        level=logging.DEBUG if args.verbose else logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s: %(message)s",
    )
    config_path = Path(args.config).expanduser()
    try:
        cfg = load_or_create(config_path)
    except (ValueError, OSError) as e:
        print(f"設定エラー: {e}", file=sys.stderr)
        return 2

    client = SignalingClient(cfg, config_path.resolve().parent)
    try:
        asyncio.run(client.run_forever())
    except KeyboardInterrupt:
        pass
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
