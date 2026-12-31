# src-tauri/libs

将 `libmpv-2.dll` 放置于此目录（或与 `furina-ncm.exe` 同级目录）。

- 运行时由 `src/audio/mpv_ffi.rs` 使用 `libloading` 动态加载，无需静态链接 MinGW 导入库。
- 未放置 DLL 时内核会自动降级为纯状态机模式（`mpv_loaded = false`），不会崩溃。
- 打包时该目录下的文件会随 Tauri `bundle.resources` 一并分发。