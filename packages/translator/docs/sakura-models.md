# Sakura 官方模型兼容

`src/translator/sakura-prompt.ts` 中的 `allowModels` 同时用于上传资格校验和工作区模型公示。增加模型时需要同时核对官方模型文件、提示词格式及 `/v1/models` 元数据。

## 本次新增模型

| 模型 ID（省略 `.gguf`）            | 提示词版本 | 元数据 `size` |
| ---------------------------------- | ---------- | ------------: |
| `sakura-14b-qwen2.5-v1.0-q4km`     | 1.0        |    8982142976 |
| `sakura-14b-qwen3-v2.0beta1-iq4xs` | 2.0        |    8174402560 |
| `sakura-14b-qwen3-v2.0beta1-q4km`  | 2.0        |    8995793920 |
| `sakura-14b-qwen3-v2.0beta1-q6k`   | 2.0        |   12115978240 |

- [v1.0 官方文件](https://huggingface.co/SakuraLLM/Sakura-14B-Qwen2.5-v1.0-GGUF/tree/main)
- [v2.0beta1 官方文件](https://huggingface.co/SakuraLLM/Sakura-14B-Qwen3-v2.0beta1-GGUF/tree/main)

元数据取自官方 GGUF 的头部和张量目录。`n_params` 是所有张量元素数量之和；`size` 是按各张量量化类型计算的张量字节总和，**不含 GGUF 头部、分词器元数据等文件开销**，不能直接填写下载文件的字节数。v1.0 Q4_K_M 的六项数据还与 llama.cpp b13549 实际 `/v1/models` 返回值交叉核对。

v2.0beta1 的三个量化文件共用 `vocab_type=2`、`n_vocab=151936`、`n_ctx_train=32768`、`n_embd=5120`、`n_params=14768307200`，但 `size` 各不相同。模型名称和六项元数据仍须全部精确匹配；运行时的 `n_ctx` 可与训练上下文不同。

## v2.0beta1 提示词

按[官方模型卡](https://huggingface.co/SakuraLLM/Sakura-14B-Qwen3-v2.0beta1-GGUF)，v2.0 删除 system prompt，user prompt 和术语表格式沿用 v1.0。

该版本使用前文时要求同时给出原文和译文。当前 `PromptContext` 仅提供 `previousSource`，因此 v2.0 暂不发送未配对的前文；v1.0 及旧版维持原行为。后续若增加成对历史，需要单独处理分段并发下的历史一致性。

本次验证覆盖上传资格判断、版本识别、实际请求形状、术语表及行边界；v2.0beta1 的三个完整模型尚未进行真实推理或翻译质量评测。它们是官方测试版本，合并前可据平台质量要求进一步评估。
