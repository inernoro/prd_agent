type DeliveryQuestion = { text: string; boundary?: string };

// 草稿可能晚于原文检查到达。只合并明确询问同一边界的通用提示，完整保留草稿里的问题和来源。
export function deliveryQuestions(boundaries: string[], questions: string[]): DeliveryQuestion[] {
  const pending = new Set(boundaries);
  const rows = questions.map(text => {
    const question = text.replace(/\s/g, '');
    for (const boundary of pending) {
      const prefix = '恰好' + boundary.replace(/\s/g, '');
      if (!question.startsWith(prefix)) continue;
      const action = question.slice(prefix.length).replace(/^时?[，,]?/, '');
      const disposition = /^(?:应(?:该)?)?(?:怎么|如何)(?:做|处理|提交|分包)(?:[？?，,。]|$)/.test(action);
      const options = /^(?:应(?:该)?)?(?:单包|分包)(?:提交)?(?:还是|[、，,或])(?:单包|分包)/.test(action);
      if (!disposition && !options) continue;
      pending.delete(boundary);
      return { text, boundary };
    }
    return { text };
  });
  return [
    ...Array.from(pending, boundary => ({
      text: `原文只说明了小于和大于两种情况。恰好 ${boundary} 时怎么做？`, boundary,
    })),
    ...rows,
  ];
}
