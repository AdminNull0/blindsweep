#!/usr/bin/env python
"""Run a command with MNEMONIC loaded from the factory vault (never printed).
  python scripts/with_vault.py npx hardhat deploy --network sepolia"""
import os, subprocess, sys
from pathlib import Path

HERE = Path(__file__).resolve().parent.parent
ROOT = HERE.parents[3]  # hackathon-factory
phrase = subprocess.run([sys.executable, str(ROOT / 'scripts' / 'vault_secret.py'), 'get', 'zama_sepolia_mnemonic'],
                        capture_output=True, text=True, check=True).stdout.strip()
env = dict(os.environ, MNEMONIC=phrase)
sys.exit(subprocess.run(' '.join(sys.argv[1:]), shell=True, cwd=HERE, env=env).returncode)
