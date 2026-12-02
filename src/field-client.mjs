import { BusinessError } from './util.mjs';

/**
 * 两台现场模拟器的 HTTP 客户端。
 *  - GET /device、GET /events（object 或 lines 两种 wire）
 *  - POST /commands（请求号 id 幂等：重试 200 原状态；同 id 异动作 409）
 *  - POST /panel/report、/panel/reboot 仅演练驱动使用（面板是演练输入）。
 */
export class FieldDevice {
  constructor(url, { key = null, fetchImpl = globalThis.fetch } = {}) {
    if (!url) throw new Error('缺少设备 URL');
    this.url = url.replace(/\/+$/, '');
    this.key = key;
    this.fetch = fetchImpl;
  }

  async #request(path, options = {}) {
    const response = await this.fetch(this.url + path, {
      headers: { 'Content-Type': 'application/json' },
      ...options,
    });
    const text = await response.text();
    return { status: response.status, text, headers: response.headers };
  }

  static #json(text) {
    return text ? JSON.parse(text) : null;
  }

  async device() {
    const { status, text } = await this.#request('/device');
    if (status !== 200) throw new Error(`GET /device 失败 ${status}: ${text}`);
    return FieldDevice.#json(text);
  }

  /**
   * 拉一页事件。设备重启后旧 boot 请求返回 409 { boot: 新boot }，
   * 抛 BootConflict 让同步层把游标重建到新代次。
   */
  async events({ boot, after = 0, limit = 16 }) {
    const path = `/events?boot=${encodeURIComponent(boot)}&after=${after}&limit=${limit}`;
    const { status, text, headers } = await this.#request(path);
    if (status === 409) {
      const body = FieldDevice.#json(text);
      if (body && typeof body === 'object' && 'boot' in body) throw new BootConflict(body.boot, body);
    }
    if (status !== 200) throw new Error(`GET /events 失败 ${status}: ${text}`);
    const isLines = headers.get('content-type')?.includes('ndjson');
    if (isLines) {
      const rows = text
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => {
          const [seq, kind, key, minute, payload] = JSON.parse(line);
          return { seq, kind, key, minute, payload };
        });
      return { wire: 'lines', boot, rows };
    }
    const body = FieldDevice.#json(text);
    return { wire: 'object', boot: body.boot ?? boot, rows: body.records ?? [] };
  }

  /**
   * 提交业务动作。返回 { outcome:'accepted'|'duplicate', record }。
   * 相同 id+verb+subject 重试得到设备上的原记录（phase 可能已 observed）。
   */
  async submitCommand({ id, verb, subject }) {
    const payload = { id: String(id), verb, subject: String(subject) };
    const { status, text } = await this.#request('/commands', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    const body = FieldDevice.#json(text);
    if (status === 202) return { outcome: 'accepted', record: body };
    if (status === 200) return { outcome: 'duplicate', record: body };
    if (status === 409) {
      throw new BusinessError('COMMAND_ID_CONFLICT', `请求号 ${id} 已用于另一个动作或对象：${body?.error ?? status}`, {
        id, verb, subject, device: this.key,
      });
    }
    if (status === 422) {
      throw new BusinessError('DEVICE_VERB_UNSUPPORTED', `设备不执行 ${verb}：${body?.error ?? status}`, { device: this.key });
    }
    throw new Error(`POST /commands 失败 ${status}: ${text}`);
  }

  async listCommands() {
    const { status, text } = await this.#request('/commands');
    if (status !== 200) throw new Error(`GET /commands 失败 ${status}`);
    const body = FieldDevice.#json(text);
    return Array.isArray(body.records) ? body.records : [];
  }

  /** 演练面板：投放一份现场报告（业务台账不把它当受理，只读取其产生的事件）。 */
  async panelReport({ key, command = null }) {
    const body = { key };
    if (command) body.command = command;
    const { status, text } = await this.#request('/panel/report', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    return { status, body: FieldDevice.#json(text) };
  }

  async panelReboot() {
    const { status, text } = await this.#request('/panel/reboot', {
      method: 'POST',
      body: JSON.stringify({}),
    });
    if (status !== 200) throw new Error(`panel reboot 失败 ${status}`);
    return FieldDevice.#json(text);
  }
}

export class BootConflict extends Error {
  constructor(newBoot, body) {
    super(`设备代次变化：当前 boot=${newBoot}，旧游标失效`);
    this.name = 'BootConflict';
    this.newBoot = newBoot;
    this.body = body;
  }
}
