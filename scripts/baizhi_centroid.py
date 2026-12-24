# -*- coding: utf-8 -*-
"""baizhi 点选验证码 —— 给定九宫格编号，算每个格子里图标（前景）的质心坐标。

用法： python baizhi_centroid.py <master图片> 7,1,6,9
输出（stdout，一行 JSON）： {"size":[w,h],"points":[[x,y],...],"cells":[...]}

前景判据：亮度 > 105 或 鲜艳（max-min > 70 且 max > 110）—— 对深色噪点背景上的
彩色/白色图标有效（2026-12-23 在真实样本上验证：4 个目标格质心与人工点击落点
相差 < 8px，且都落在同一前景连通块内）。
"""
import sys, json

try:
    import numpy as np
    from PIL import Image
except Exception as e:  # pragma: no cover
    sys.stderr.write("need PIL+numpy: %s\n" % e)
    sys.exit(2)


def main():
    img_path = sys.argv[1]
    cells = [int(x) - 1 for x in sys.argv[2].split(",")]
    im = Image.open(img_path).convert("RGB")
    a = np.asarray(im).astype(np.float32)
    H, W, _ = a.shape
    mx = a.max(axis=2); mn = a.min(axis=2); sat = mx - mn
    lum = 0.299 * a[..., 0] + 0.587 * a[..., 1] + 0.114 * a[..., 2]
    mask = (lum > 105) | ((sat > 70) & (mx > 110))
    pts = []
    for c in cells:
        r, col = divmod(c, 3)
        y0, y1 = r * H // 3, (r + 1) * H // 3
        x0, x1 = col * W // 3, (col + 1) * W // 3
        cm = mask[y0:y1, x0:x1]
        ys, xs = np.nonzero(cm)
        if len(xs) == 0:  # 阈值没捞到东西就退回格子中心
            pts.append([round((x0 + x1) / 2), round((y0 + y1) / 2)])
        else:
            pts.append([int(round(xs.mean() + x0)), int(round(ys.mean() + y0))])
    print(json.dumps({"size": [W, H], "points": pts, "cells": cells}))


if __name__ == "__main__":
    main()