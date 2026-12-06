package {
  import flash.display.Loader;
  import flash.display.Sprite;
  import flash.display.Stage3D;
  import flash.display.StageAlign;
  import flash.display.StageScaleMode;
  import flash.display3D.Context3D;
  import flash.events.Event;
  import flash.events.ErrorEvent;
  import flash.events.IOErrorEvent;
  import flash.events.ProgressEvent;
  import flash.events.SecurityErrorEvent;
  import flash.external.ExternalInterface;
  import flash.net.URLRequest;
  import flash.system.Capabilities;
  import flash.system.LoaderContext;

  // Stage3D + chained-load probe.
  //
  // Reports every step through ExternalInterface so the page console alone says
  // how far a kernel got:
  //   start -> requestContext3D -> CONTEXT3D_CREATE -> configureBackBuffer
  //   -> clear/present -> child load issued -> child PROGRESS/COMPLETE/ERROR
  //
  // The back buffer cycles colour every 30 frames so "did it really present"
  // is answerable from a screenshot too.
  public class S3DProbe extends Sprite {
    private var ctx:Context3D;
    private var frames:int = 0;
    private var loader:Loader;
    private var colours:Array = [
      [0.10, 0.80, 0.20], // green
      [0.90, 0.20, 0.20], // red
      [0.20, 0.30, 0.95], // blue
      [0.95, 0.85, 0.10]  // yellow
    ];

    public function S3DProbe() {
      if (stage) init(); else addEventListener(Event.ADDED_TO_STAGE, init);
    }

    private function log(msg:String):void {
      trace("[s3dprobe] " + msg);
      try { ExternalInterface.call("console.log", "[s3dprobe] " + msg); } catch (e:*) {}
    }

    private function init(e:Event = null):void {
      removeEventListener(Event.ADDED_TO_STAGE, init);
      stage.scaleMode = StageScaleMode.NO_SCALE;
      stage.align = StageAlign.TOP_LEFT;
      log("start player=" + Capabilities.version +
          " size=" + stage.stageWidth + "x" + stage.stageHeight);
      var s3d:Stage3D = stage.stage3Ds[0];
      s3d.addEventListener(Event.CONTEXT3D_CREATE, onCreate);
      s3d.addEventListener(ErrorEvent.ERROR, onError);
      // NOTE: "auto" reproduces a Chromium 142 port bug (Error #3702);
      // "direct" is the mode that works.
      s3d.requestContext3D("direct");
      log("requestContext3D(direct) issued");
      startChildLoad();
    }

    private function startChildLoad():void {
      loader = new Loader();
      var info:* = loader.contentLoaderInfo;
      info.addEventListener(Event.OPEN, function (ev:Event):void { log("child OPEN"); });
      info.addEventListener(ProgressEvent.PROGRESS, function (ev:ProgressEvent):void {
        log("child PROGRESS " + ev.bytesLoaded + "/" + ev.bytesTotal);
      });
      info.addEventListener(Event.COMPLETE, function (ev:Event):void {
        log("child COMPLETE");
        addChild(loader);
      });
      info.addEventListener(IOErrorEvent.IO_ERROR, function (ev:IOErrorEvent):void {
        log("child IO_ERROR " + ev.text);
      });
      info.addEventListener(SecurityErrorEvent.SECURITY_ERROR, function (ev:SecurityErrorEvent):void {
        log("child SECURITY_ERROR " + ev.text);
      });
      loader.load(new URLRequest("S3DChild.swf"), new LoaderContext());
      log("child load issued");
    }

    private function onError(e:ErrorEvent):void {
      log("CONTEXT3D ERROR: " + e.text);
    }

    private function onCreate(e:Event):void {
      ctx = Stage3D(e.target).context3D;
      log("CONTEXT3D_CREATE driver=" + ctx.driverInfo);
      try {
        ctx.configureBackBuffer(800, 600, 0, false);
        log("configureBackBuffer ok");
        paint(0);
        log("first clear+present ok");
      } catch (err:Error) {
        log("DRAW FAILED: " + err.message);
      }
      addEventListener(Event.ENTER_FRAME, onFrame);
    }

    private function paint(i:int):void {
      var c:Array = colours[i % colours.length];
      ctx.clear(c[0], c[1], c[2]);
      ctx.present();
    }

    private function onFrame(e:Event):void {
      if (!ctx) return;
      frames++;
      try { paint(int(frames / 30)); } catch (err:Error) {
        log("frame error: " + err.message);
        removeEventListener(Event.ENTER_FRAME, onFrame);
        return;
      }
      if (frames == 1 || frames % 120 == 0) log("frames=" + frames);
    }
  }
}
