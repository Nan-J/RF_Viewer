# RF Viewer

在 VS Code 内直接查看 MAT 和 [UAV-M100-Hovering](https://genesys-lab.org/hovering-uavs) BIN 文件中的原始 I/Q。波形、幅值包络和 STFT 时频图上下排列，共用一条时间轴。

## 使用

1. 在 VS Code 命令面板执行 **Extensions: Install from VSIX…**，选择 `rf-viewer-0.3.1.vsix`。
2. 打开项目文件夹，点击 `.mat` 或形如 `uav1_6ft_burst1_1.bin` 的文件。**BIN 必须与同名 JSON 放在同一目录。** 如果文件已改名，请同步修改 JSON 文件名，再执行 **RF Viewer: 打开 I/Q 文件（MAT / BIN）…**。其他用途的 `.bin` 文件保留原有打开方式。
3. 在顶部修改参数，图表会自动更新。在任一图内横向拖动即可放大同一时间段，双击或点 **全时段** 恢复。移动指针可在三张图上查看同一采样时刻。

插件在 VS Code 扩展主机上运行 Python，需要 `numpy`、`scipy` 和 `h5py`。本项目可使用 `RF_STFT/.venv/bin/python`。插件会查找工作区和上级目录中的 `.venv`、活动的 Python 环境以及 PATH。也可以在 VS Code 设置中指定 **RF Viewer › Python Path**（解释器的完整路径）。在其他机器上可用 `python -m pip install numpy scipy h5py` 安装依赖。远程工作区使用远程主机的 Python。

## 文件与参数

**MAT** 支持 HDF5 / MATLAB v7.3 和 SciPy 可读取的经典 MAT 文件。顶层变量可以是两个等长的实数行向量或列向量 `I`、`Q`，也可以是一个复数向量 `IQ`。大小写均可。时间轴和频率轴沿用 DroneRFb-DIR 的采集设置（**80 MS/s，2440 MHz**）。

**UAV-M100-Hovering BIN** 按 [GENESYS 数据说明](https://genesys-lab.org/hovering-uavs) 读取无文件头的 `cf16_le`，即小端 float16 按 `I₀, Q₀, I₁, Q₁, …` 交织，每对 4 字节。每个文件对应一次传输，文件名依次给出无人机编号、距离、burst 和传输序号。

- 打开 `uav1_6ft_burst1_1.bin` 时，插件会查找同目录下的 `uav1_6ft_burst1_1.json`。缺少该文件会直接报错并隐藏图表，补齐后点击 **重试** 即可。
- 插件读取 JSON 的 `global` 中的 `core:sample_rate` 和 `captures` 中的 `core:center_frequency` 或 `core:frequency`（单位 Hz）。例如上面的样本含 97,978 对 I/Q，采样率为 10 MS/s，时长为 9.7978 ms，中心频率为 2406.5 MHz。
- 如果 JSON 中省略了采样率字段，采用 **10 MS/s**。省略中心频率时，光标显示基带频偏。若声明了 `core:datatype` 或 `annotations` 中的 `core:sample_count`，会检查格式及点数是否匹配。

## 幅值显示

- **DroneRFb-DIR MAT** 始终按文件中的原始 I/Q 值绘图，工具栏隐藏归一化控件。
- **UAV-M100-Hovering BIN** 在顶部 **归一化** 中可选 **原始值** 或 **÷32768**（默认）。后者将 I 和 Q 同除以 32768，保留相位和两路的相对幅度。除数依据本数据集的实测分量范围选取。

波形右上角显示当前尺度下的全段复信号 RMS 和峰值。I 和 Q 各自在 [−1, 1] 内时，复幅值仍可大于 1。切换模式不会修改文件，拖动放大也不会改变除数。

包络随波形同步缩放。相对功率谱中的功率和参考功率带有相同的缩放因子，取比值后抵消，因此切换时复用 STFT。纵轴自适应，波形外形可能不变，请查看幅值刻度与统计值。

## 时间与频率

两套默认值在各自的采样率下对应 6.4 μs 的包络平滑窗和 25.6 μs 的 STFT 分析窗。各项均可按点数调整。

| 文件 | 平滑窗 | NFFT | 窗长 | 步长 |
| --- | ---: | ---: | ---: | ---: |
| MAT | 512 | 2048 | 2048 | 1024 |
| M100 BIN | 64 | 256 | 256 | 128 |

| 顶部控件 | 含义 |
| --- | --- |
| 波形通道 | 默认 I/Q 叠加，也可单独查看 I 或 Q。 |
| 包络、平滑窗 | 默认每个平滑窗计算一次 `sqrt(mean(I² + Q²))`。也可以选平均幅值 `mean(sqrt(I² + Q²))`。取 1 点时两种算法都显示瞬时幅值。 |
| NFFT、窗长、步长 | 使用对称 Hamming 窗，步长 ≤ 窗长 ≤ NFFT。NFFT 大于窗长时做零填充。 |
| 单边谱 / 双边谱 | 默认双边谱。单边谱从同一份复数 STFT 中取非负频率（含直流，功率保持原值）。80 MS/s 时，单边视图对应基带 0 至 40 MHz，射频 2440 至 2480 MHz。 |
| 双边频率顺序 | 默认 FFTShift，零频居中。FFT 原序按 `[0, Fs)` 排列，光标仍按带符号的基带频偏换算读数。 |

时频图固定使用 Viridis 配色。色标上下限根据当前时间范围内完整双边时频图的 2% 和 99.8% 分位数自动确定，单边和双边视图共用。

波形概览保留每个显示区间内的原始最小值和最大值，放大后可显示逐点波形。包络平滑以文件首个采样点对齐，末组使用实际点数。包络概览按原时间顺序连接每个区间的首尾值和峰谷。STFT 始终使用原始复数 I/Q。

STFT 的参考功率为当前视区内完整双边谱各频点时间平均 PSD 的最大值。显示时在**线性功率**上合并相邻帧和同一频率半区的相邻频点，再取 `10 log10(P / P_ref)`。偶数 NFFT 的奈奎斯特频点归入 −Fs/2，单边显示的频点数为 NFFT/2，奇数时为 (NFFT+1)/2。靠近文件两端、没有完整分析窗覆盖的帧中心区域留空。

## 开发

用 VS Code 打开 `RF_Viewer` 目录并按 **F5**，在扩展开发宿主的 `test_data` 中选择样本。用 `python -m unittest discover -s tests -v` 运行回归测试。前端和扩展入口均为 JavaScript，无需 npm 构建。可用 `npx @vscode/vsce package --allow-missing-repository` 重新打包。
