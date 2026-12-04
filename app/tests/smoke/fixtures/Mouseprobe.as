package {
  import flash.display.Sprite;
  import flash.display.StageDisplayState;
  import flash.events.Event;
  import flash.events.MouseEvent;
  import flash.events.TimerEvent;
  import flash.external.ExternalInterface;
  import flash.utils.Timer;

  // 鼠标输入探针（Architecture §3「键盘输入和 IME」的姊妹样本）。
  // Keyprobe 只能证明键盘进了插件进程；本样本用来证明**鼠标**进了插件进程：
  // 计数 MOUSE_MOVE / MOUSE_DOWN / MOUSE_UP / CLICK / DOUBLE_CLICK，
  // 并把 stage.mouseX/mouseY 一起暴露，供页面 JS 通过 ExternalInterface 读取。
  //
  // 用法：
  //   flash.mouseProbe()        → "move=3 down=1 up=1 click=1 dbl=0 xy=240,470 fs=idle"
  //   flash.resetMouse()        → 清零
  //   flash.armFullscreen(true) → 再点一下就尝试 stage.displayState = FULL_SCREEN
  //                               （用来区分"事件到了插件"与"到了插件但不构成 user activation"）
  public class Mouseprobe extends Sprite {
    private var moves:int = 0;
    private var downs:int = 0;
    private var ups:int = 0;
    private var clicks:int = 0;
    private var doubles:int = 0;
    private var lastX:Number = -1;
    private var lastY:Number = -1;
    private var armed:Boolean = false;
    private var fullscreen:String = 'idle';
    // 心跳：证明 SWF 确实在跑、并且 ExternalInterface 的读数与构造函数共享同一份状态。
    // 没有它，'move=0' 无法区分"鼠标没进来"和"SWF 根本没起来"。
    private var ticks:int = 0;

    public function Mouseprobe() {
      mouseEnabled = true;
      stage.doubleClickEnabled = true;
      draw();
      // 只挂 stage：根 Sprite 的命中区靠 graphics 绘制，和 stage 尺寸不一致时会漏事件
      // （实测过：默认 500x375 的 movie 缩到 400x300 时，根 Sprite 收不到、stage 收得到）。
      stage.addEventListener(MouseEvent.MOUSE_MOVE, onMove);
      stage.addEventListener(MouseEvent.MOUSE_DOWN, onDown);
      stage.addEventListener(MouseEvent.MOUSE_UP, onUp);
      stage.addEventListener(MouseEvent.CLICK, onClick);
      stage.addEventListener(MouseEvent.DOUBLE_CLICK, onDoubleClick);
      var beat:Timer = new Timer(100);
      beat.addEventListener(TimerEvent.TIMER, function ():void { ticks += 1; });
      beat.start();
      if (ExternalInterface.available) {
        ExternalInterface.addCallback('mouseProbe', dump);
        ExternalInterface.addCallback('resetMouse', reset);
        ExternalInterface.addCallback('armFullscreen', arm);
      }
      trace('[mouseprobe] ready');
    }

    private function draw(): void {
      graphics.beginFill(0xBFE3FF);
      graphics.drawRect(0, 0, 400, 300);
      graphics.endFill();
      graphics.lineStyle(1, 0x2A6FBB);
      graphics.moveTo(200, 0);
      graphics.lineTo(200, 300);
      graphics.moveTo(0, 150);
      graphics.lineTo(400, 150);
    }

    private function onMove(event:MouseEvent):void {
      moves += 1;
      lastX = event.localX;
      lastY = event.localY;
    }

    private function onDown(event:MouseEvent):void {
      downs += 1;
      lastX = event.localX;
      lastY = event.localY;
    }

    private function onUp(event:MouseEvent):void {
      ups += 1;
    }

    private function onClick(event:MouseEvent):void {
      clicks += 1;
      if (armed) requestFullscreen();
    }

    private function onDoubleClick(event:MouseEvent):void {
      doubles += 1;
    }

    // 全屏请求是"user activation 是否成立"的判据：
    // 事件到了插件、但 Flash 这边拿不到 activation 时，这里会抛 SecurityError。
    private function requestFullscreen():void {
      armed = false;
      try {
        stage.displayState = StageDisplayState.FULL_SCREEN;
        fullscreen = 'granted';
        var timer:Timer = new Timer(700, 1);
        timer.addEventListener(TimerEvent.TIMER, function ():void {
          try {
            stage.displayState = StageDisplayState.NORMAL;
            fullscreen = 'granted-restored';
          } catch (restoreError:*) {
            fullscreen = 'granted-restore-failed:' + restoreError;
          }
        });
        timer.start();
      } catch (error:*) {
        fullscreen = 'denied:' + error;
      }
    }

    private function arm(value:*):String {
      armed = value === true || value === 'true' || value === 1;
      return 'armed=' + armed;
    }

    private function reset():String {
      moves = 0;
      downs = 0;
      ups = 0;
      clicks = 0;
      doubles = 0;
      lastX = -1;
      lastY = -1;
      fullscreen = 'idle';
      return 'reset';
    }

    private function dump():String {
      return 'tick=' + ticks + ' move=' + moves + ' down=' + downs + ' up=' + ups + ' click=' + clicks +
        ' dbl=' + doubles + ' xy=' + Math.round(lastX) + ',' + Math.round(lastY) + ' fs=' + fullscreen;
    }
  }
}
