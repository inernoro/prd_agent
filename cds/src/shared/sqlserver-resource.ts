/** Catalog classification only. Execution verifies the actual managed container and image. */
export function isSqlServerResource(service: { basePresetId?: string; dockerImage?: string }): boolean {
  return service.basePresetId === 'sqlserver' || /(?:^|\/)mssql\/server(?:[:@]|$)/i.test(service.dockerImage || '');
}
