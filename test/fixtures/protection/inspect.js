({
  access: 'public',
  method: async () => {
    const keys = [];
    const walk = (value, path) => {
      if (value === null || typeof value !== 'object') return;
      for (const [key, child] of Object.entries(value)) {
        keys.push(path ? `${path}.${key}` : key);
        walk(child, path ? `${path}.${key}` : key);
      }
    };
    walk(context.protection, '');
    return { keys, protection: JSON.parse(JSON.stringify(context.protection)) };
  },
});
