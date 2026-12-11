# RF Viewer

在 VS Code 内直接打开原始 I/Q 的 `.mat` 文件。波形、幅值包络和 STFT 时频图上下排列，共用一条时间轴。

## 使用

1. 在 VS Code 命令面板执行 **Extensions: Install from VSIX…**，选择 `rf-viewer-0.1.2.vsix`。
2. 打开项目文件夹，点击一个 `.mat` 文件。也可以执行 **RF Viewer: 打开 I/Q MAT 文件…**。若已有其他 MAT 编辑器，使用 **Reopen Editor With… → RF Viewer**。
3. 在顶部修改参数，图表会自动更新。在任一图内横向拖动即可放大同一时间段，双击或点 **全时段** 恢复。移动指针可在三张图上查看同一采样时刻。

插件在 VS Code 扩展主机上运行 Python，需要 `numpy`、`scipy` 和 `h5py`。本项目可使用 `RF_STFT/.venv/bin/python`。插件会查找工作区和上级目录中的 `.venv`、活动的 Python 环境以及 PATH。也可以在 VS Code 设置中指定 **RF Viewer › Python Path**（解释器的完整路径）。在其他机器上可用 `python -m pip install numpy scipy h5py` 安装依赖。远程工作区使用远程主机的 Python。

## 文件与参数

支持 HDF5 / MATLAB v7.3 和 SciPy 可读取的经典 MAT 文件。顶层变量可以是两个等长的实数行向量或列向量 `I`、`Q`，也可以是一个复数向量 `IQ`。大小写均可。时间轴和频率轴采用 DroneRFb-DIR 的采集设置（**80 MS/s，2440 MHz**），显示在文件名下方的采样点数和时长之后。

| 顶部控件 | 含义 |
| --- | --- |
| 波形通道 | 显示原始采样，默认 I/Q 叠加，也可单独查看 I 或 Q。 |
| 包络、平滑窗 | 默认每 512 点计算一次 `sqrt(mean(I² + Q²))`。也可以选平均幅值 `mean(sqrt(I² + Q²))`。取 1 点时两种算法都显示瞬时幅值。 |
| NFFT、窗长、步长 | 默认分别为 2048、2048、1024 点，使用对称 Hamming 窗。步长 ≤ 窗长 ≤ NFFT；NFFT 大于窗长时做零填充。 |
| 单边谱 / 双边谱 | 默认双边谱。单边谱从同一份复数 STFT 中取非负频率（含直流，功率保持原值）。80 MS/s 时，单边视图对应基带 0 至 40 MHz，射频 2440 至 2480 MHz。 |
| 双边频率顺序 | 默认 FFTShift，零频居中；FFT 原序按 `[0, Fs)` 排列。纵轴为基带 MHz，时频图上的光标读数显示对应的射频 MHz。 |
| 配色 | 支持 Viridis、Magma 和灰度。色标上下限根据当前时间范围内完整双边时频图的 2% 和 99.8% 分位数自动确定，两种视图共用。 |

波形概览保留每个显示区间内的原始最小值和最大值；放大后可显示逐点波形。包络平滑以文件首个采样点对齐，末组使用实际点数。包络概览按原时间顺序连接每个区间的首尾值和峰谷。STFT 始终使用原始复数 I/Q。

STFT 的参考功率为当前视区内完整双边谱各频点时间平均 PSD 的最大值。显示时在**线性功率**上合并相邻帧和同一频率半区的相邻频点，再取 `10 log10(P / P_ref)`。偶数 NFFT 的奈奎斯特频点归入 −Fs/2，单边显示的频点数为 NFFT/2；奇数时为 (NFFT+1)/2。靠近文件两端、没有完整分析窗覆盖的帧中心区域留空。

## 开发

用 VS Code 打开 `RF_Viewer` 目录并按 **F5**，在扩展开发宿主的 `test_data` 中选择样本。前端和扩展入口均为 JavaScript，无需 npm 构建。可用 `npx @vscode/vsce package --allow-missing-repository` 重新打包。
