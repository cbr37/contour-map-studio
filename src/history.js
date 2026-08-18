'use strict';
/* 统一撤销/重做：所有编辑操作（地形、风场、洋流、气候参数）都以此为历史记录 */
const History = {
  stack: [], index: -1, limit: 60, onChange: null,
  push(cmd) {           // cmd = { undo(), redo() }
    this.stack.length = this.index + 1;
    this.stack.push(cmd);
    if (this.stack.length > this.limit) this.stack.shift();
    this.index = this.stack.length - 1;
    this._notify();
  },
  undo() {
    if (this.index < 0) return false;
    this.stack[this.index--].undo();
    this._notify();
    return true;
  },
  redo() {
    if (this.index >= this.stack.length - 1) return false;
    this.stack[++this.index].redo();
    this._notify();
    return true;
  },
  clear() { this.stack.length = 0; this.index = -1; this._notify(); },
  _notify() { if (this.onChange) this.onChange(); },
};
