// Loads and holds the bars of one symbol and timeframe for Mt5Bridge.
// An indicator never waits for history, so loading cannot hold back the EA.
#property strict
#property indicator_chart_window
#property indicator_buffers 7
#property indicator_plots   7
#property indicator_type1   DRAW_NONE
#property indicator_type2   DRAW_NONE
#property indicator_type3   DRAW_NONE
#property indicator_type4   DRAW_NONE
#property indicator_type5   DRAW_NONE
#property indicator_type6   DRAW_NONE
#property indicator_type7   DRAW_NONE

input int WantedBars = 500;

double g_time[], g_open[], g_high[], g_low[], g_close[], g_volume[];
double g_all_loaded[]; // last element: 1 when the server has no older history

int OnInit()
  {
   SetIndexBuffer(0, g_time);
   SetIndexBuffer(1, g_open);
   SetIndexBuffer(2, g_high);
   SetIndexBuffer(3, g_low);
   SetIndexBuffer(4, g_close);
   SetIndexBuffer(5, g_volume);
   SetIndexBuffer(6, g_all_loaded);
   return INIT_SUCCEEDED;
  }

int OnCalculate(const int rates_total, const int prev_calculated, const datetime &time[],
                const double &open[], const double &high[], const double &low[], const double &close[],
                const long &tick_volume[], const long &volume[], const int &spread[])
  {
   for(int i = MathMax(prev_calculated - 1, 0); i < rates_total; i++)
     {
      g_time[i] = (double)time[i];
      g_open[i] = open[i];
      g_high[i] = high[i];
      g_low[i] = low[i];
      g_close[i] = close[i];
      g_volume[i] = (double)tick_volume[i];
      g_all_loaded[i] = 0;
     }
   // Asking for more bars than there are starts the download of the next part.
   // Its arrival calls OnCalculate again. Timers do not run in this indicator.
   if(rates_total > 0 && rates_total < WantedBars)
     {
      MqlRates rates[];
      CopyRates(_Symbol, _Period, 0, WantedBars, rates);
      long local = SeriesInfoInteger(_Symbol, _Period, SERIES_TERMINAL_FIRSTDATE);
      g_all_loaded[rates_total - 1] = local > 0 && local <= SeriesInfoInteger(_Symbol, _Period, SERIES_SERVER_FIRSTDATE);
     }
   return rates_total;
  }
