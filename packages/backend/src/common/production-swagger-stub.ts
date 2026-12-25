const noop = () => () => undefined;
export const ApiBody = noop;
export const ApiConsumes = noop;
export const ApiExcludeController = noop;
export const ApiExcludeEndpoint = noop;
export const ApiHeader = noop;
export const ApiOperation = noop;
export const ApiParam = noop;
export const ApiProperty = noop;
export const ApiPropertyOptional = noop;
export const ApiQuery = noop;
export const ApiResponse = noop;
// Terminus invokes both decorators as soon as the health controller loads.
export const ApiOkResponse = noop;
export const ApiServiceUnavailableResponse = noop;
export const ApiTags = noop;
export const DocumentBuilder = class {};
export const SwaggerModule = { createDocument: () => ({}), setup: () => undefined };
export default {};
