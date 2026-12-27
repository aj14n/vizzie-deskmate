const record = value => value && typeof value === 'object' && !Array.isArray(value);
const label = (value, fallback) => typeof value === 'string' && value.trim() ? value.trim().slice(0, 2000) : fallback;

export function readElicitation(message, schema) {
  if (schema?.type !== 'object' || !record(schema.properties)) return null;
  const required = schema.required ?? [];
  if (!Array.isArray(required)) return null;
  const fields = new Map();
  for (const [key, property] of Object.entries(schema.properties)) {
    if (property?.type !== 'string' || !key || key.length > 160 || Object.hasOwn(Object.prototype, key)) return null;
    const choices = property.oneOf ?? property.enum;
    let options;
    if (choices !== undefined) {
      if (!Array.isArray(choices) || !choices.length || choices.length > 30) return null;
      options = choices.map(choice => typeof choice === 'string'
        ? { value: choice, title: choice }
        : { value: choice?.const, title: label(choice?.title, choice?.const), description: label(choice?.description) });
      if (options.some(option => typeof option.value !== 'string' || option.value.length > 2000)
          || new Set(options.map(option => option.value)).size !== options.length) return null;
    }
    const maxLength = Math.min(Number.isSafeInteger(property.maxLength) ? property.maxLength : 2000, 2000);
    const minLength = Number.isSafeInteger(property.minLength) ? property.minLength : 0;
    if (minLength < 0 || maxLength < minLength) return null;
    fields.set(key, { key, title: label(property.title, key), description: label(property.description),
      required: required.includes(key), options, minLength, maxLength,
      ...(options?.some(choice => choice.value === property.default) ? { default: property.default } : {}) });
  }
  if (!fields.size || fields.size > 16 || required.some(key => !fields.has(key))) return null;
  for (const field of fields.values()) {
    const custom = fields.get(field.key + ':text');
    if (field.options && custom && !custom.options && !custom.required && !field.required) {
      field.custom = custom;
      fields.delete(custom.key);
    }
  }
  return { message: label(message), fields: [...fields.values()] };
}

export function validateElicitationAnswer(form, values) {
  if (!record(values)) throw Error('请选择或填写答案。');
  const content = [], answerPairs = [];
  const allowed = new Set();
  for (const field of form.fields) {
    allowed.add(field.key);
    if (field.custom) allowed.add(field.custom.key);
    const value = Object.hasOwn(values, field.key) ? values[field.key] : undefined;
    const custom = field.custom && Object.hasOwn(values, field.custom.key) ? values[field.custom.key] : undefined;
    if (value !== undefined && custom !== undefined) throw Error('请选择一个答案。');
    if (value === undefined && custom === undefined) {
      if (field.required) throw Error('请回答「' + field.title + '」。');
      continue;
    }
    if (field.options && custom === undefined) {
      const option = field.options.find(option => option.value === value);
      if (!option) throw Error('这个选项已不可用。');
      content.push([field.key, value]);
      answerPairs.push({ title: field.title, answer: option.title });
      continue;
    }
    const target = custom === undefined ? field : field.custom;
    const text = custom ?? value;
    if (typeof text !== 'string' || !text.trim()) throw Error('请填写「' + field.title + '」。');
    if (text.length < target.minLength) throw Error('「' + field.title + '」至少填写 ' + target.minLength + ' 个字符。');
    if (text.length > target.maxLength) throw Error('「' + field.title + '」最多填写 ' + target.maxLength + ' 个字符。');
    content.push([target.key, text]);
    answerPairs.push({ title: field.title, answer: text });
  }
  if (!content.length || Object.keys(values).some(key => !allowed.has(key))) throw Error('请至少回答一项。');
  return { content: Object.fromEntries(content), answerPairs, answers: answerPairs.map(pair => pair.answer) };
}
