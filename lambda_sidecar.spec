# -*- mode: python ; coding: utf-8 -*-


a = Analysis(
    ['C:/andy/codebase/lambda_app/build/sidecar_entry.py'],
    pathex=['C:/andy/codebase/lambda_app'],
    binaries=[],
    datas=[],
    hiddenimports=['lambda_app.providers.deepseek', 'lambda_app.providers.anthropic', 'lambda_app.providers.openai_chat', 'lambda_app.providers.offline', 'lambda_app.memory.db', 'lambda_app.mcp.connector', 'lambda_app.skills.registry'],
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=['tiktoken', 'numpy', 'pandas', 'scipy', 'torch', 'transformers', 'matplotlib', 'pytest', 'PyQt5', 'PySide2', 'tkinter', 'unittest'],
    noarchive=False,
    optimize=0,
)
pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    a.binaries,
    a.datas,
    [],
    name='lambda_sidecar',
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=True,
    upx_exclude=[],
    runtime_tmpdir=None,
    console=True,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
)
