'use strict';
/* =========================================================
 * City Studio · 撤销 / 重做（自包含，不引用任何外部文件）
 * 快照 = 一次城市生成的参数（类型 / 规模 / 种子）。
 * 视图（缩放/平移）不入栈：重新生成时保留当前视图。
 * 命名空间：window.CityStudio.History
 * ========================================================= */
(function (NS) {
  'use strict';

  const History = {
    stack: [],   // [{type, size, seed}]
    idx: -1,     // 当前栈顶指针
    LIMIT: 50,   // 快照上限（超出丢弃最旧的）

    /** 压入快照；与当前快照相同则忽略（去抖） */
    push(snap) {
      const cur = this.stack[this.idx];
      if (cur && cur.type === snap.type && cur.size === snap.size && cur.seed === snap.seed) return;
      this.stack.length = this.idx + 1;              // 截断 redo 分支
      this.stack.push({ type: snap.type, size: snap.size, seed: snap.seed });
      if (this.stack.length > this.LIMIT) this.stack.shift();
      this.idx = this.stack.length - 1;
    },

    /** 返回上一步快照；无则 null */
    undo() {
      if (this.idx > 0) { this.idx--; return { ...this.stack[this.idx] }; }
      return null;
    },

    /** 返回下一步快照；无则 null */
    redo() {
      if (this.idx < this.stack.length - 1) { this.idx++; return { ...this.stack[this.idx] }; }
      return null;
    },

    canUndo() { return this.idx > 0; },
    canRedo() { return this.idx < this.stack.length - 1; },
    count() { return this.stack.length; },

    clear() { this.stack = []; this.idx = -1; },
  };

  NS.History = History;
})(window.CityStudio = window.CityStudio || {});
