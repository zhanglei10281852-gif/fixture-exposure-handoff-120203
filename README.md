# 多温区积分记录的网关漂移与工装借还

合成温区刻度。rack span 为物理暴露范围，clock 的边界是同一启动下的映射，local 时间不等于场时。receipt 是现场实领，return 是实还。

资料目录 inputs 包含 case.json。资料入口只检查文件和 JSON 外层格式。

## 本地运行

使用 Node.js 22 和 npm 安装锁定环境、检查资料并运行测试。

```sh
npm ci --ignore-scripts --no-audit --no-fund
node inspect-inputs.mjs
npm test
```

可向检查入口传入另一个资料目录。输出包含相对文件名及字节数，错误会附上文件名。
