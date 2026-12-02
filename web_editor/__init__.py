"""A browser video editor laid out like DaVinci Resolve that renders through DaVinci Resolve Studio.

The browser does the editing and the grading (the grade math lives in static/js/grade.js); this package serves the
editor, keeps the media and its proxies, and renders: through Resolve (attached to a running Resolve, or a headless
one it starts with -nogui) or, when Resolve is not available, through ffmpeg with the same baked LUT.
"""
