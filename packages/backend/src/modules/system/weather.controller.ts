import { BadRequestException, Controller, Get, Query, UseGuards } from '@nestjs/common';
import { AuthGuard } from '../auth/auth.guard';
import { WeatherService } from './weather.service';

const within = (value: unknown, most: number) => {
  const number = typeof value === 'string' && value.trim() ? Number(value) : Number.NaN;
  if (!(Math.abs(number) <= most)) throw new BadRequestException('Choose a place on Earth.');
  return number;
};

@UseGuards(AuthGuard)
@Controller('system/weather')
export class WeatherController {
  constructor(private readonly weather: WeatherService) {}

  @Get()
  read(@Query('latitude') latitude: string, @Query('longitude') longitude: string) {
    return this.weather.read(within(latitude, 90), within(longitude, 180));
  }

  @Get('/places')
  places(@Query('name') name: string, @Query('zone') zone?: string) {
    const wanted = typeof name === 'string' ? name.trim() : '';
    if (wanted.length < 2 || wanted.length > 80) throw new BadRequestException('Write at least two letters of the place.');
    return this.weather.places(wanted, typeof zone === 'string' ? zone : undefined);
  }
}
